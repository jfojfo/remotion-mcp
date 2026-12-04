import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createGunzip} from 'node:zlib';
import {Parser, extract} from 'tar';
import type {IncomingMessage} from 'node:http';
import type {ResolvedConfig} from './config.js';
import {ToolError} from './errors.js';
import {fsyncDir, readJsonFile, treeSize, writeJsonAtomic} from './fs-utils.js';
import {parseRelativePath, projectIdFor, type ProjectRef} from './paths.js';
import {isIgnored, takeSnapshot} from './snapshot.js';

export const UPLOAD_HANDLE = /^upload:([A-Za-z0-9_-]+-[a-f0-9]{12})\/([a-f0-9]{64})$/;
type UploadedProject = {warnings?: string[]; project: string; projectId: string; projectVersion: string; name: string; files: number; totalBytes: number};
export const byteLimit = (max: number) => {
	let bytes = 0;
	return new Transform({transform(chunk: Buffer, _encoding, cb) {
		bytes += chunk.length;
		cb(bytes > max ? new ToolError('UPLOAD_TOO_LARGE', 'Upload exceeds the configured size limit') : null, chunk);
	}});
};

/** Uploaded revisions are immutable; one logical project reuses its dependency cache. */
export class ProjectUploads {
	private uploading = false;
	constructor(private config: ResolvedConfig) {}
	private stateFile(id: string, version: string) { return path.join(this.config.storage.uploadedProjectsDir, `${id}.${version}.json`); }
	resolve(handle: string): ProjectRef {
		const match = UPLOAD_HANDLE.exec(handle);
		if (!match) throw new ToolError('PROJECT_PATH_INVALID', 'Invalid uploaded project handle');
		const [, id, version] = match;
		const rec = readJsonFile<UploadedProject>(this.stateFile(id, version));
		if (!rec || rec.project !== handle) throw new ToolError('PROJECT_NOT_FOUND', 'Unknown uploaded project revision');
		return {project: handle, projectId: id, root: this.config.storage.uploadedProjectsDir, absPath: path.join(this.config.storage.uploadedProjectsDir, id, version)};
	}
	async receive(req: IncomingMessage, name: string): Promise<UploadedProject> {
		if (!name || name.length > 100 || /[\x00-\x1f/\\]/.test(name)) throw new ToolError('INVALID_ARGUMENT', 'Project name must be 1..100 characters without slashes/control characters');
		if (this.uploading) throw new ToolError('UPLOAD_BUSY', 'Another project upload is in progress');
		this.uploading = true;
		const tmp = path.join(this.config.storage.uploadsDir, crypto.randomUUID());
		try {
			await fsp.mkdir(tmp, {mode: 0o700});
			const archive = path.join(tmp, 'project.tar.gz');
			await pipeline(req, byteLimit(this.config.snapshot.maxBytes), fs.createWriteStream(archive, {flags: 'wx', mode: 0o600}));
			let count = 0, bytes = 0;
			const seen = new Set<string>();
			let parser: Parser;
			parser = new Parser({strict: true, onReadEntry: entry => {
				try {
					const rel = entry.path.replace(/^(\.\/)+/, '').replace(/\/$/, '');
					if (!rel && entry.type === 'Directory') { entry.resume(); return; }
					parseRelativePath(rel, 'archive entry');
					if (!['File', 'Directory'].includes(entry.type)) throw new ToolError('UPLOAD_INVALID', 'Only regular files and directories may be uploaded', {path: rel, type: entry.type});
					const parts = rel.split('/');
					if (parts.some((part, i) => isIgnored(parts.slice(0, i + 1).join('/'), part))) throw new ToolError('UPLOAD_INVALID', 'Archive contains dependencies, cache or generated output', {path: rel});
					const key = rel.normalize('NFC').toLowerCase();
					if (seen.has(key)) throw new ToolError('UPLOAD_INVALID', 'Duplicate or case-colliding archive entry', {path: rel});
					seen.add(key);
					bytes += entry.size;
					if (++count > this.config.snapshot.maxFiles * 2 || bytes > this.config.snapshot.maxBytes) throw new ToolError('UPLOAD_TOO_LARGE', 'Expanded project exceeds configured limits');
					entry.resume();
				} catch (err) { parser.abort(err as Error); }
			}});
			// Bound decompressed tar bytes too, including padding and metadata entries.
			await pipeline(fs.createReadStream(archive), createGunzip(), byteLimit(this.config.snapshot.maxBytes + this.config.snapshot.maxFiles * 4096), parser);
			const unpacked = path.join(tmp, 'unpacked');
			await fsp.mkdir(unpacked, {mode: 0o700});
			await extract({file: archive, cwd: unpacked, strict: true, preservePaths: false, filter: (_name, entry) => 'type' in entry && ['File', 'Directory'].includes(entry.type)});
			const snapshot = await takeSnapshot({projectAbs: unpacked, destDir: path.join(tmp, 'source'), limits: this.config.snapshot});
			const id = projectIdFor(`upload:${name}`), version = snapshot.digest;
			const handle = `upload:${id}/${version}`;
			const hasTypeScriptConfig = snapshot.files.some(f => f.path === 'remotion.config.ts');
			const warning = hasTypeScriptConfig && !snapshot.files.some(f => f.path === 'tsconfig.json')
				? {warnings: ['Include tsconfig.json at the project root so Remotion can load remotion.config.ts.']} : {};
			const existing = readJsonFile<UploadedProject>(this.stateFile(id, version));
			if (existing && fs.existsSync(path.join(this.config.storage.uploadedProjectsDir, id, version))) return {...existing, ...warning};
			if (await treeSize(this.config.storage.uploadedProjectsDir) + snapshot.totalBytes > this.config.uploads.maxStoredBytes) throw new ToolError('PROJECT_CAPACITY', 'Uploaded project storage is full; delete unused revisions first');
			const dir = path.join(this.config.storage.uploadedProjectsDir, id);
			await fsp.mkdir(dir, {recursive: true, mode: 0o700});
			if ((await fsp.lstat(dir)).isSymbolicLink()) throw new ToolError('UPLOAD_INVALID', 'Project storage must not be a symlink');
			const rec: UploadedProject = {...warning, project: handle, projectId: id, projectVersion: version, name, files: snapshot.files.length, totalBytes: snapshot.totalBytes};
			// Persist identity first. If interrupted before rename, retry can fill in the
			// missing revision instead of leaving an unregistered directory behind.
			writeJsonAtomic(this.stateFile(id, version), rec);
			await fsyncDir(this.config.storage.uploadedProjectsDir);
			await fsp.rename(snapshot.dir, path.join(dir, version));
			await fsyncDir(dir);
			await fsyncDir(this.config.storage.uploadedProjectsDir);
			return rec;
		} finally {
			await fsp.rm(tmp, {recursive: true, force: true});
			this.uploading = false;
		}
	}
	async listRevisions(handle: string) {
		const ref = this.resolve(handle);
		const entries = await fsp.readdir(path.dirname(ref.absPath), {withFileTypes: true});
		const revisions = entries.filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
			.map(entry => `upload:${ref.projectId}/${entry.name}`).sort();
		return {projectId: ref.projectId, revisions};
	}

	async remove(handle: string) {
		const ref = this.resolve(handle);
		await fsp.rm(ref.absPath, {recursive: true, force: true});
		// Keep the tiny handle record so project cache cleanup and historical queries work.
		return {project: handle, status: 'deleted'};
	}
}
