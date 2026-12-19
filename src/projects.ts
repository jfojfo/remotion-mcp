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
/** Server-side bookkeeping kept in the revision record; never returned to upload clients. */
type RevisionState = UploadedProject & {lastUsedAt?: string; deletedAt?: string; deleteReason?: 'deleted' | 'expired'};
const publicRecord = ({lastUsedAt: _u, deletedAt: _d, deleteReason: _r, ...rec}: RevisionState): UploadedProject => rec;
const STATE_FILE = /^([A-Za-z0-9_-]+-[a-f0-9]{12})\.([a-f0-9]{64})\.json$/;
const PROJECT_DIR = /^[A-Za-z0-9_-]+-[a-f0-9]{12}$/;
/** A directory that is not a symlink: deletion must never reach another project through a link. */
const isRealDir = (p: string) => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } };
/** Only a confirmed absence counts as "gone"; unexpected filesystem errors must not trigger deletion. */
const isMissing = (err: unknown) => (err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR';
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
	/** Serializes "does this revision exist" decisions: upload commit, deletion and expiry. */
	private chain: Promise<unknown> = Promise.resolve();
	constructor(private config: ResolvedConfig) {}
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const result = this.chain.then(fn);
		this.chain = result.catch(() => undefined);
		return result;
	}
	/** Startup only (no upload can be in flight): removes temp and trash directories left by a crash. */
	async removeLeftovers() {
		const dir = this.config.storage.uploadsDir;
		for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
			await fsp.rm(path.join(dir, name), {recursive: true, force: true}).catch(() => undefined);
		}
	}
	private stateFile(id: string, version: string) { return path.join(this.config.storage.uploadedProjectsDir, `${id}.${version}.json`); }
	private revisionDir(id: string, version: string) { return path.join(this.config.storage.uploadedProjectsDir, id, version); }
	resolve(handle: string): ProjectRef {
		const match = UPLOAD_HANDLE.exec(handle);
		if (!match) throw new ToolError('PROJECT_PATH_INVALID', 'Invalid uploaded project handle');
		const [, id, version] = match;
		const rec = readJsonFile<RevisionState>(this.stateFile(id, version));
		if (!rec || rec.project !== handle) throw new ToolError('PROJECT_NOT_FOUND', 'Unknown uploaded project revision');
		return {project: handle, projectId: id, root: this.config.storage.uploadedProjectsDir, absPath: this.revisionDir(id, version)};
	}
	/** Like resolve(), but the revision's files must still exist; explains why they do not. */
	resolveLive(handle: string): ProjectRef {
		const ref = this.resolve(handle);
		const [, id, version] = UPLOAD_HANDLE.exec(handle)!;
		const rec = readJsonFile<RevisionState>(this.stateFile(id, version));
		if (!rec?.deletedAt && this.isLiveRevision(id, version)) return ref;
		if (!rec?.deletedAt && fs.existsSync(ref.absPath)) throw new ToolError('STORAGE_FAILED', 'Uploaded revision storage is not a plain directory', {project: handle});
		if (rec?.deleteReason === 'expired') {
			throw new ToolError('PROJECT_EXPIRED', 'Uploaded project revision expired after being unused; upload the project again', {project: handle, deletedAt: rec.deletedAt, retentionHours: this.config.uploads.retentionHours});
		}
		throw new ToolError('PROJECT_NOT_FOUND', 'Uploaded project revision was deleted; upload the project again', {project: handle, ...(rec?.deletedAt ? {deletedAt: rec.deletedAt} : {})});
	}
	/** Records use of a live revision; idle time for expiry counts from the last call. */
	touch(handle: string) {
		const match = UPLOAD_HANDLE.exec(handle);
		if (!match) return;
		const [, id, version] = match;
		const file = this.stateFile(id, version);
		const rec = readJsonFile<RevisionState>(file);
		if (!rec || rec.project !== handle || rec.deletedAt) return;
		writeJsonAtomic(file, {...rec, lastUsedAt: new Date().toISOString()});
	}
	/**
	 * Live revisions idle since before `cutoff`. Records written before idle tracking existed
	 * get `lastUsedAt = now`, so an upgrade never deletes revisions that may still be in use.
	 */
	idleRevisions(cutoff: number): {handle: string; projectId: string}[] {
		const out: {handle: string; projectId: string}[] = [];
		let names: string[] = [];
		try { names = fs.readdirSync(this.config.storage.uploadedProjectsDir); } catch { return out; }
		for (const name of names) {
			const m = STATE_FILE.exec(name);
			if (!m) continue;
			const [, id, version] = m;
			const file = path.join(this.config.storage.uploadedProjectsDir, name);
			const rec = readJsonFile<RevisionState>(file);
			if (!rec || rec.project !== `upload:${id}/${version}` || rec.deletedAt || !this.isLiveRevision(id, version)) continue;
			if (!rec.lastUsedAt) {
				// Skipped either way this pass; a failed write only delays the start of its clock.
				try { writeJsonAtomic(file, {...rec, lastUsedAt: new Date().toISOString()}); } catch { /* retried next pass */ }
				continue;
			}
			if (Date.parse(rec.lastUsedAt) < cutoff) out.push({handle: rec.project, projectId: id});
		}
		return out;
	}
	private isLiveRevision(id: string, version: string) {
		return isRealDir(path.join(this.config.storage.uploadedProjectsDir, id)) && isRealDir(this.revisionDir(id, version));
	}
	/** True while any revision directory of this project still exists. */
	hasLiveRevisions(projectId: string) {
		const dir = path.join(this.config.storage.uploadedProjectsDir, projectId);
		try {
			if (!fs.lstatSync(dir).isDirectory()) return false;
			return fs.readdirSync(dir, {withFileTypes: true}).some(e => e.isDirectory() && /^[a-f0-9]{64}$/.test(e.name));
		} catch (err) {
			return !isMissing(err);
		}
	}
	/**
	 * Projects whose revisions all ended and at least one of them by expiry. Their caches are
	 * unusable; recomputed on every pass so a cleanup lost to a crash or error is retried.
	 */
	expiredProjects(candidates: ReadonlySet<string>): Set<string> {
		const out = new Set<string>();
		if (candidates.size === 0) return out;
		let names: string[] = [];
		try { names = fs.readdirSync(this.config.storage.uploadedProjectsDir); } catch { return out; }
		for (const name of names) {
			const m = STATE_FILE.exec(name);
			if (!m || !candidates.has(m[1]) || out.has(m[1])) continue;
			if (readJsonFile<RevisionState>(path.join(this.config.storage.uploadedProjectsDir, name))?.deleteReason === 'expired') out.add(m[1]);
		}
		for (const id of out) if (this.hasLiveRevisions(id)) out.delete(id);
		return out;
	}
	/** Bytes of stored source revisions; the small handle records and tombstones are not counted. */
	private async storedSourceBytes() {
		let total = 0;
		for (const name of await fsp.readdir(this.config.storage.uploadedProjectsDir).catch(() => [] as string[])) {
			const dir = path.join(this.config.storage.uploadedProjectsDir, name);
			if (PROJECT_DIR.test(name) && isRealDir(dir)) total += await treeSize(dir);
		}
		return total;
	}
	/**
	 * Deletes one revision's files and keeps its small record (history, cache cleanup and a
	 * clear error for the stale handle). The caller holds the project lock.
	 */
	private async dropRevision(handle: string, reason: 'deleted' | 'expired', stillEligible: (rec: RevisionState) => boolean): Promise<boolean> {
		const [, id, version] = UPLOAD_HANDLE.exec(handle)!;
		const trash = path.join(this.config.storage.uploadsDir, `trash-${crypto.randomUUID()}`);
		const moved = await this.serial(async () => {
			const file = this.stateFile(id, version);
			const rec = readJsonFile<RevisionState>(file);
			if (!rec || !stillEligible(rec)) return false;
			if (!fs.existsSync(this.revisionDir(id, version))) return false;
			if (!this.isLiveRevision(id, version)) throw new ToolError('STORAGE_FAILED', 'Uploaded revision storage is not a plain directory; nothing was deleted', {project: handle});
			try {
				await fsp.rename(this.revisionDir(id, version), trash);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
				return false;
			}
			try {
				writeJsonAtomic(file, {...rec, deletedAt: new Date().toISOString(), deleteReason: reason});
			} catch (err) {
				// Without its tombstone the revision must stay live: put the files back.
				await fsp.rename(trash, this.revisionDir(id, version)).catch(() => undefined);
				throw err;
			}
			await fsp.rmdir(path.join(this.config.storage.uploadedProjectsDir, id)).catch(() => undefined);
			return true;
		});
		if (moved) await fsp.rm(trash, {recursive: true, force: true}).catch(() => undefined);
		return moved;
	}
	/** Retries removal of trash left by a failed deletion (startup sweeps everything anyway). */
	async sweepTrash() {
		const dir = this.config.storage.uploadsDir;
		for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
			if (name.startsWith('trash-')) await fsp.rm(path.join(dir, name), {recursive: true, force: true}).catch(() => undefined);
		}
	}
	/** Expires a revision unless it was used again after `cutoff`. */
	expire(handle: string, cutoff: number) {
		return this.dropRevision(handle, 'expired', rec => !rec.deletedAt && !!rec.lastUsedAt && Date.parse(rec.lastUsedAt) < cutoff);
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
			return await this.serial(async () => {
				const existing = readJsonFile<RevisionState>(this.stateFile(id, version));
				if (existing && !existing.deletedAt && this.isLiveRevision(id, version)) {
					// Re-uploading the same content counts as use and restarts the idle period.
					writeJsonAtomic(this.stateFile(id, version), {...existing, lastUsedAt: new Date().toISOString()});
					return {...publicRecord(existing), ...warning};
				}
				if (await this.storedSourceBytes() + snapshot.totalBytes > this.config.uploads.maxStoredBytes) throw new ToolError('PROJECT_CAPACITY', 'Uploaded project storage is full; delete unused revisions first');
				const dir = path.join(this.config.storage.uploadedProjectsDir, id);
				await fsp.mkdir(dir, {recursive: true, mode: 0o700});
				if ((await fsp.lstat(dir)).isSymbolicLink()) throw new ToolError('UPLOAD_INVALID', 'Project storage must not be a symlink');
				const rec: UploadedProject = {...warning, project: handle, projectId: id, projectVersion: version, name, files: snapshot.files.length, totalBytes: snapshot.totalBytes};
				// Persist identity first. If interrupted before rename, retry can fill in the
				// missing revision instead of leaving an unregistered directory behind.
				writeJsonAtomic(this.stateFile(id, version), {...rec, lastUsedAt: new Date().toISOString()} satisfies RevisionState);
				await fsyncDir(this.config.storage.uploadedProjectsDir);
				await fsp.rename(snapshot.dir, path.join(dir, version));
				await fsyncDir(dir);
				await fsyncDir(this.config.storage.uploadedProjectsDir);
				return rec;
			});
		} finally {
			await fsp.rm(tmp, {recursive: true, force: true});
			this.uploading = false;
		}
	}
	async listRevisions(handle: string) {
		const ref = this.resolve(handle);
		const entries = await fsp.readdir(path.dirname(ref.absPath), {withFileTypes: true}).catch(err => {
			if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw err;
		});
		const revisions = entries.filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
			.map(entry => `upload:${ref.projectId}/${entry.name}`).sort();
		return {projectId: ref.projectId, revisions};
	}

	async remove(handle: string) {
		this.resolve(handle);
		// Keep the tiny handle record so project cache cleanup and historical queries work.
		await this.dropRevision(handle, 'deleted', () => true);
		return {project: handle, status: 'deleted'};
	}
}
