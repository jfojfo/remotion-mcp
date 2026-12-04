import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {create} from 'tar';
import {sha256File} from './fs-utils.js';
import {takeSnapshot} from './snapshot.js';
import type {Artifact} from './store.js';

/** An empty download lock older than this is a crash leftover (pid not written yet). */
const STALE_EMPTY_LOCK_MS = 30_000;

/** Preserve a configured proxy prefix: https://host/prefix/mcp -> /prefix/projects. */
export const transferUrl = (mcpUrl: string, route: string) => {
	const base = new URL(mcpUrl);
	if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error('Use an HTTP(S) MCP URL without credentials');
	base.search = ''; base.hash = '';
	base.pathname = base.pathname.replace(/\/mcp\/?$/, '/');
	if (!base.pathname.endsWith('/')) base.pathname += '/';
	if (!route.startsWith('/projects') && !route.startsWith('/artifacts/')) throw new Error('Unexpected transfer route');
	return new URL(route.slice(1), base);
};

export const uploadProject = async ({directory, name, url}: {directory: string; name: string; url: string; token?: string}) => {
	const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'remotion-upload-'));
	try {
		const snapshot = await takeSnapshot({projectAbs: path.resolve(directory), destDir: path.join(temp, 'source'), limits: {maxFiles: 20_000, maxBytes: 2 * 1024 ** 3}});
		const file = path.join(temp, 'project.tar.gz');
		await create({file, cwd: snapshot.dir, gzip: true, portable: true}, snapshot.files.map(f => f.path));
		const endpoint = transferUrl(url, '/projects'); endpoint.searchParams.set('name', name);
		const response = await fetch(endpoint, {method: 'POST', headers: {'content-type': 'application/gzip', 'content-length': String((await fsp.stat(file)).size)}, body: Readable.toWeb(fs.createReadStream(file)) as unknown as BodyInit, duplex: 'half', redirect: 'error'} as RequestInit & {duplex: string});
		if (!response.ok) throw new Error(`Upload failed (${response.status}): ${await response.text()}`);
		const result = await response.json() as {warnings?: string[]; project: string; projectId: string; projectVersion: string; files: number; totalBytes: number};
		if (result.projectVersion !== snapshot.digest) throw new Error('Uploaded project digest does not match the local snapshot');
		return result;
	} finally { await fsp.rm(temp, {recursive: true, force: true}); }
};

export const pullArtifact = async ({artifact, destination, url, overwrite = false}: {artifact: Artifact; destination: string; url: string; token?: string; overwrite?: boolean}) => {
	if (artifact.kind !== 'download' || !artifact.downloadPath || !artifact.artifactId || !/^job_[a-z0-9]+_[a-f0-9]+$/.test(artifact.artifactId) || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || !/^[a-f0-9]{64}$/.test(artifact.sha256)) throw new Error('A valid downloadable artifact is required');
	const target = path.resolve(destination);
	await fsp.mkdir(path.dirname(target), {recursive: true});
	const checkTarget = async () => {
		const st = await fsp.lstat(target).catch(err => { if (err.code !== 'ENOENT') throw err; return null; });
		if (st && (!overwrite || !st.isFile() || st.isSymbolicLink())) throw new Error('Local output already exists or is not a regular file; use --overwrite for a regular file');
	};
	await checkTarget();
	const partial = path.join(path.dirname(target), `.${path.basename(target)}.${artifact.artifactId}.partial`);
	const lock = partial + '.lock';
	try {
		const text = await fsp.readFile(lock, 'utf8');
		const pid = Number(text.trim());
		if (text.trim() && Number.isSafeInteger(pid) && pid > 0) {
			try { process.kill(pid, 0); } catch (err) { if ((err as NodeJS.ErrnoException).code === 'ESRCH') await fsp.unlink(lock).catch(() => undefined); }
		} else if (Date.now() - (await fsp.stat(lock)).mtimeMs > STALE_EMPTY_LOCK_MS) {
			// A crash between creating the lock and writing the pid leaves it empty forever.
			await fsp.unlink(lock).catch(() => undefined);
		}
	} catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
	const held = await fsp.open(lock, 'wx', 0o600);
	try {
		await held.writeFile(String(process.pid));
		const st = await fsp.lstat(partial).catch(err => { if (err.code !== 'ENOENT') throw err; return null; });
		if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error('Download partial must be a regular file');
		let offset = st?.size ?? 0;
		if (offset > artifact.bytes) { await fsp.truncate(partial); offset = 0; }
		if (offset < artifact.bytes) {
			// File GET/HEAD is public. Never forward the MCP bearer token to downloads.
			const headers: Record<string, string> = {};
			if (offset) { headers.Range = `bytes=${offset}-`; headers['If-Range'] = `"${artifact.sha256}"`; }
			const response = await fetch(transferUrl(url, artifact.downloadPath), {headers, redirect: 'error'});
			if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}): ${await response.text()}`);
			if (response.headers.get('etag') !== `"${artifact.sha256}"`) { await response.body.cancel(); throw new Error('Download ETag does not match'); }
			if (response.status === 206) {
				if (response.headers.get('content-range') !== `bytes ${offset}-${artifact.bytes - 1}/${artifact.bytes}`) { await response.body.cancel(); throw new Error('Invalid resume range'); }
			} else if (response.status === 200) offset = 0;
			else { await response.body.cancel(); throw new Error('Unexpected download status'); }
			await pipeline(Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]), fs.createWriteStream(partial, {flags: offset ? 'a' : 'w', mode: 0o600}));
		}
		const actual = await sha256File(partial);
		if (actual.sha256 !== artifact.sha256 || actual.bytes !== artifact.bytes) {
			await fsp.unlink(partial);
			throw new Error('Downloaded artifact failed size/SHA-256 validation; original output was preserved');
		}
		const fd = await fsp.open(partial, 'r'); try { await fd.sync(); } finally { await fd.close(); }
		await checkTarget();
		if (overwrite) await fsp.rename(partial, target);
		else { await fsp.link(partial, target); await fsp.unlink(partial); }
		return {path: target, ...actual};
	} finally { await held.close(); await fsp.unlink(lock).catch(() => undefined); }
};
