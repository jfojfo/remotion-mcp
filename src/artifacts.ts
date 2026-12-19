import fs from 'node:fs';
import fsp, {type FileHandle} from 'node:fs/promises';
import path from 'node:path';
import type {ResolvedConfig} from './config.js';
import {ToolError} from './errors.js';
import {copyFileHashed, fsyncDir, readJsonFile, sha256File, treeSize, writeJsonAtomic} from './fs-utils.js';
import {parseRelativePath, prepareOutputDir} from './paths.js';
import type {Artifact, PublishRecord} from './store.js';
import type {MediaMetadata} from './verify.js';

type ArtifactRecord = {projectId: string; fileRel: string; artifact: Artifact; expired?: boolean};
const ID = /^job_[a-z0-9]+_[a-f0-9]+$/;
const PROJECT = /^[A-Za-z0-9_-]+-[a-f0-9]{12}$/;
/** Artifacts committed with `retentionHours: 0` carry no expiresAt and never expire. */
const isExpired = (artifact: Artifact) => artifact.expiresAt !== undefined && !(Date.parse(artifact.expiresAt) > Date.now());
export const encodeArtifactPath = (rel: string) => '/artifacts/' + rel.split('/').map(encodeURIComponent).join('/');

/** Immutable, server-private deliverables. Project cache cleanup never touches this store. */
export class ArtifactStore {
	private records = new Map<string, ArtifactRecord>();
	private active = new Map<string, number>();
	private chain: Promise<unknown> = Promise.resolve();
	constructor(private config: ResolvedConfig) {}
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const result = this.chain.then(fn);
		this.chain = result.catch(() => undefined);
		return result;
	}
	private manifest(id: string) { return path.join(this.config.storage.artifactStateDir, `${id}.json`); }
	private async safeFile(rel: string) {
		parseRelativePath(rel, 'artifact');
		let current = this.config.storage.artifactsDir;
		for (const part of ['', ...rel.split('/').slice(0, -1)]) {
			current = path.join(current, part);
			const st = await fsp.lstat(current);
			if (!st.isDirectory() || st.isSymbolicLink()) throw new ToolError('ARTIFACT_INVALID', 'Artifact directory is not a private regular directory');
		}
		return path.join(this.config.storage.artifactsDir, rel);
	}
	load() {
		for (const name of fs.readdirSync(this.config.storage.artifactStateDir)) {
			const rec = readJsonFile<ArtifactRecord>(path.join(this.config.storage.artifactStateDir, name));
			if (rec?.artifact?.artifactId && ID.test(rec.artifact.artifactId) && PROJECT.test(rec.projectId) && name === `${rec.artifact.artifactId}.json` && rec.fileRel === `${rec.projectId}/${rec.artifact.artifactId}/${rec.artifact.output}`) this.records.set(rec.artifact.artifactId, rec);
		}
	}
	private async pruneLocked() {
		for (const [id, rec] of this.records) {
			if (rec.expired || !isExpired(rec.artifact) || this.active.has(id)) continue;
			try {
				const file = await this.safeFile(rec.fileRel).catch(() => null);
				if (file) await fsp.unlink(file).catch(err => { if (err.code !== 'ENOENT') throw err; });
				rec.expired = true;
				writeJsonAtomic(this.manifest(id), rec);
			} catch (err) {
				// One undeletable file must not block other expiries or new deliveries; retried next pass.
				rec.expired = false;
				process.stderr.write(`remotion-mcp: could not expire artifact ${id}: ${(err as Error).message}\n`);
			}
		}
	}
	prune() { return this.serial(() => this.pruneLocked()); }
	commit(args: {jobId: string; projectId: string; output: string; source: string; media: MediaMetadata; record: (rec: PublishRecord) => void; beforeCommit: () => void}): Promise<Artifact> {
		return this.serial(async () => {
			const {jobId, projectId, output, source, media} = args;
			if (!ID.test(jobId) || !PROJECT.test(projectId)) throw new ToolError('ARTIFACT_INVALID', 'Invalid artifact identifier');
			await this.pruneLocked();
			const digest = await sha256File(source);
			if (await treeSize(this.config.storage.artifactsDir) + digest.bytes > this.config.artifacts.maxBytes) throw new ToolError('ARTIFACT_CAPACITY', 'Artifact storage is full; retained deliverables were not deleted');
			const fileRel = `${projectId}/${jobId}/${parseRelativePath(output, 'output')}`;
			const root = this.config.storage.artifactsDir;
			if ((await fsp.lstat(root)).isSymbolicLink()) throw new ToolError('ARTIFACT_INVALID', 'Artifact root must not be a symlink');
			const dir = await prepareOutputDir(root, fileRel);
			const target = await this.safeFile(fileRel);
			const partial = target + '.partial';
			const artifact: Artifact = {kind: 'download', artifactId: jobId, output, path: encodeArtifactPath(fileRel), downloadPath: encodeArtifactPath(fileRel), filename: path.posix.basename(output), mimeType: {png: 'image/png', mov: 'video/quicktime', mp4: 'video/mp4', wav: 'audio/wav'}[media.format], ...digest, media, publishedAt: new Date().toISOString(), ...(this.config.artifacts.retentionHours > 0 ? {expiresAt: new Date(Date.now() + this.config.artifacts.retentionHours * 3600_000).toISOString()} : {})};
			args.record({kind: 'download', output, partial: fileRel + '.partial', ...digest, media, startedAt: new Date().toISOString(), artifact});
			let committed = false;
			try {
				await copyFileHashed(source, partial, {mode: 0o600});
				const copied = await sha256File(partial);
				if (copied.sha256 !== digest.sha256 || copied.bytes !== digest.bytes) throw new ToolError('PUBLISH_VERIFY_FAILED', 'Stored artifact digest does not match');
				args.beforeCommit();
				// Each job owns a new directory. A pre-existing target is never replaced.
				await fsp.link(partial, target);
				committed = true;
				await fsp.unlink(partial);
				await fsyncDir(dir);
				const rec: ArtifactRecord = {projectId, fileRel, artifact};
				writeJsonAtomic(this.manifest(jobId), rec);
				await fsyncDir(this.config.storage.artifactStateDir);
				this.records.set(jobId, rec);
				return artifact;
			} finally { if (!committed) await fsp.unlink(partial).catch(() => undefined); }
		});
	}
	async recover(projectId: string, pub: PublishRecord): Promise<Artifact | null> {
		const artifact = pub.artifact;
		if (!artifact?.artifactId || !ID.test(artifact.artifactId) || !PROJECT.test(projectId)) return null;
		const fileRel = `${projectId}/${artifact.artifactId}/${parseRelativePath(pub.output, 'output')}`;
		try {
			const target = await this.safeFile(fileRel);
			if (!(await fsp.lstat(target)).isFile()) return null;
			const actual = await sha256File(target);
			if (actual.sha256 !== pub.sha256 || actual.bytes !== pub.bytes) return null;
			const rec: ArtifactRecord = {projectId, fileRel, artifact};
			writeJsonAtomic(this.manifest(artifact.artifactId), rec);
			this.records.set(artifact.artifactId, rec);
			await fsp.unlink(target + '.partial').catch(() => undefined);
			return artifact;
		} catch { return null; }
	}
	/**
	 * Not serialized: a commit may spend minutes copying and hashing a large video, and
	 * downloads must not queue behind it. The lookup, limits and `active` reservation run
	 * synchronously, so prune (which only deletes expired, inactive records) cannot race
	 * with an open of a record that open() itself would accept.
	 */
	async open(downloadPath: string): Promise<{handle: FileHandle; artifact: Artifact; release: () => void}> {
		const rec = [...this.records.values()].find(r => r.artifact.downloadPath === downloadPath);
		if (!rec) throw new ToolError('ARTIFACT_NOT_FOUND', 'Unknown artifact');
		if (rec.expired || isExpired(rec.artifact)) throw new ToolError('ARTIFACT_EXPIRED', 'Artifact retention period has ended');
		if ([...this.active.values()].reduce((a, b) => a + b, 0) >= this.config.artifacts.maxConcurrentDownloads) throw new ToolError('DOWNLOAD_BUSY', 'Too many concurrent downloads; retry later');
		const id = rec.artifact.artifactId!;
		this.active.set(id, (this.active.get(id) ?? 0) + 1);
		let released = false;
		const release = () => {
			if (released) return;
			released = true;
			const count = this.active.get(id)! - 1;
			if (count) this.active.set(id, count); else this.active.delete(id);
		};
		let handle: FileHandle | undefined;
		try {
			handle = await fsp.open(await this.safeFile(rec.fileRel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
			const st = await handle.stat();
			if (!st.isFile() || st.size !== rec.artifact.bytes) throw new Error('size mismatch');
		} catch {
			await handle?.close().catch(() => undefined);
			release();
			throw new ToolError('ARTIFACT_UNAVAILABLE', 'Stored artifact is missing or invalid');
		}
		return {handle, artifact: rec.artifact, release};
	}
}
