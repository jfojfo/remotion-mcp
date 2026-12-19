import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {IncomingMessage} from 'node:http';
import {BrowserManager} from './browser.js';
import {cleanProjectCache, type CleanupResult} from './cleanup.js';
import {RUNTIME_DIR_NAME, type ResolvedConfig} from './config.js';
import type {OpContext, Phase, PhaseProgress} from './context.js';
import {ToolError, toErrorPayload, type ErrorPayload} from './errors.js';
import {readJsonFile, removeTreeQuiet, sha256File, treeSize, writeJsonAtomic} from './fs-utils.js';
import {JobLog, pruneLogs} from './logs.js';
import {
	assertProjectOnDisk,
	formatProjectPath,
	parseOutputPath,
	parseProjectPath,
	parseRelativePath,
	type ProjectRef,
} from './paths.js';
import {execQuick, processGroupMembers, processStartTime, terminateGroup, type ProcessRecord} from './process.js';
import {assertOutputTarget, publishArtifact} from './publish.js';
import {Redactor, type PathRule} from './redact.js';
import {bundle, instrumentBrowser, listCompositions, renderContact, renderStill, renderVideo, writePropsFile, type CompositionInfo} from './remotion.js';
import {parseRenderOptions, glSchema, type ContactOptions} from './render-options.js';
import {assembleContact} from './contact.js';
import {JobTiming} from './timing.js';
import {setTimeout as delay} from 'node:timers/promises';
import {assertEntryInSnapshot, takeSnapshot} from './snapshot.js';
import {
	JobStore,
	ProjectRegistry,
	isTerminal,
	newJobId,
	type Artifact,
	type JobParams,
	type JobRecord,
	type JobStatus,
	type JobType,
} from './store.js';
import {probeToolchain, requireToolchain, which} from './toolchain.js';
import {verifyMedia, verifyPng} from './verify.js';
import {
	opTmpDir,
	prepareWorkspace,
	requireReadyWorkspace,
	syncSource,
	verifyRemotionPackages,
} from './workspace.js';
import {SERVER_NAME, SERVER_VERSION} from './version.js';
import {ArtifactStore, encodeArtifactPath} from './artifacts.js';
import {ProjectUploads} from './projects.js';
import {fileTransferInfo} from './file-transfer-info.js';

type LockHolder = {kind: 'job' | 'operation' | 'recovery'; id: string; operation?: string};

type RunState = {
	abort: AbortController;
	committing: boolean;
	committed: boolean;
	done: Promise<void>;
	reason: 'cancel' | 'shutdown' | null;
};

/** `project` is the exact handle or path (absent in records written before it was added). */
type OperationRecord = {opId: string; projectId: string; project?: string; operation: string; process: ProcessRecord | null};

const MAX_INPUT_PROPS_BYTES = 1024 * 1024;
const CANCEL_WAIT_MS = 10_000;
const PROGRESS_PERSIST_MS = 1000;
const PREVIEW_PRIORITY_WINDOW_MS = 5 * 60_000;
const SERVER_INFO_PROBE_TTL_MS = 5 * 60_000;
const MAINTENANCE_INTERVAL_MS = 5 * 60_000;
const PROJECT_ID_RE = /^[A-Za-z0-9_-]+-[0-9a-f]{12}$/;

const now = () => new Date().toISOString();
const boundedText = (text: string, bytes: number) => Buffer.from(text).subarray(0, bytes).toString('utf8').replace(/\uFFFD$/, '');
export type JobQuery = {jobId: string; logCursor?: number; maxLogBytes?: number; view?: 'summary' | 'details'; waitMs?: number; waitFor?: 'revision' | 'terminal' | 'phase'; sinceRevision?: number};

export type ServerInfo = Record<string, unknown>;

export class Service {
	readonly artifacts: ArtifactStore;
	readonly uploads: ProjectUploads;
	readonly store: JobStore;
	readonly registry: ProjectRegistry;
	readonly browser: BrowserManager;
	private readonly baseRedactor: Redactor;
	private readonly queue: string[] = [];
	private readonly running = new Map<string, RunState>();
	private readonly locks = new Map<string, LockHolder>();
	private readonly outputs = new Map<string, string>();
	private readonly logs = new Map<string, JobLog>();
	private readonly operations = new Map<string, OperationRecord>();
	private readonly operationsFile: string;
	private readonly lockFile: string;
	private readonly lastPersist = new Map<string, number>();
	private readonly timings = new Map<string, JobTiming>();
	private recoveryIssues: {jobId: string | null; projectId: string; project: string | null; message: string; pgid: number}[] = [];
	private recoveryTimer: NodeJS.Timeout | null = null;
	private maintenanceTimer: NodeJS.Timeout | null = null;
	private maintenanceRunning: Promise<void> | null = null;
	private cacheCapacityPending = false;
	/** A prepare finished while a pass was running: run one more pass right after it. */
	private maintenanceRerun = false;
	private shuttingDown = false;
	readonly startedAt = now();

	constructor(readonly config: ResolvedConfig) {
		this.artifacts = new ArtifactStore(config);
		this.uploads = new ProjectUploads(config);
		this.store = new JobStore(config.storage.jobsDir);
		this.registry = new ProjectRegistry(config.storage.projectsStateDir);
		this.browser = new BrowserManager(config);
		this.operationsFile = path.join(config.storage.stateDir, 'operations.json');
		this.lockFile = path.join(config.storage.dataDir, 'server.lock');
		this.baseRedactor = new Redactor({rules: this.baseRules(), secrets: [config.token]});
	}

	private baseRules(): PathRule[] {
		const {storage, homeDir} = this.config;
		const rules: PathRule[] = [];
		const add = (from: string, to: string) => {
			rules.push({from, to});
			try {
				const real = fs.realpathSync(from);
				if (real !== from) rules.push({from: real, to});
			} catch {
				// path may not exist yet
			}
		};
		add(storage.cacheDir, `${RUNTIME_DIR_NAME}/cache`);
		add(storage.dataDir, `${RUNTIME_DIR_NAME}/data`);
		add(storage.runtimeDir, RUNTIME_DIR_NAME);
		add(storage.baseDir, '<service-dir>');
		add(os.tmpdir(), '<tmp>');
		add(homeDir, '~');
		return rules;
	}

	redact(text: string) {
		return this.baseRedactor.apply(text);
	}

	/**
	 * Node and webpack resolve packages by walking up from the workspace. A node_modules
	 * directory above the cache would leak packages into project builds.
	 */
	storageWarnings(): string[] {
		const warnings: string[] = [];
		let dir = path.dirname(this.config.storage.cacheDir);
		for (;;) {
			if (fs.existsSync(path.join(dir, 'node_modules'))) {
				warnings.push(
					`${this.redact(path.join(dir, 'node_modules'))} exists above the cache; module resolution from project workspaces can reach it. Run the service from a directory without node_modules in its ancestors.`,
				);
			}
			const parent = path.dirname(dir);
			if (parent === dir) break;
			dir = parent;
		}
		return warnings;
	}

	// ---------------------------------------------------------------- lifecycle

	async start() {
		await this.acquireInstanceLock();
		this.store.load();
		this.artifacts.load();
		await this.recover();
		await this.uploads.removeLeftovers();
		this.cacheCapacityPending = true;
		await this.maintain();
		this.maintenanceTimer = setInterval(() => void this.maintain(), MAINTENANCE_INTERVAL_MS);
		this.maintenanceTimer.unref();
		pruneLogs(this.config.storage.logsDir, this.config.logs.maxJobLogs, new Set());
	}

	private async acquireInstanceLock() {
		const existing = readJsonFile<{pid: number; startedAt: string | null}>(this.lockFile);
		if (existing && existing.pid !== process.pid) {
			const start = await processStartTime(existing.pid);
			if (start && (existing.startedAt === null || start === existing.startedAt)) {
				throw new Error(`Another remotion-mcp instance (pid ${existing.pid}) is using this working directory`);
			}
		}
		writeJsonAtomic(this.lockFile, {pid: process.pid, startedAt: await processStartTime(process.pid)});
	}

	/** Graceful stop: running jobs are stopped and marked `interrupted` (never resumed). */
	async stop() {
		this.shuttingDown = true;
		if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
		if (this.recoveryTimer) clearInterval(this.recoveryTimer);
		for (const jobId of this.queue.splice(0)) {
			// The caller is told to submit again: give it a full idle period after the restart.
			const queued = this.store.get(jobId);
			if (queued) this.touchProject(queued);
			this.finishJob(jobId, 'interrupted', {
				error: {code: 'INTERRUPTED', message: 'Service stopped before the job started; submit it again', details: {}},
			});
		}
		const waits: Promise<void>[] = [];
		for (const [, state] of this.running) {
			state.reason = 'shutdown';
			if (!state.committing) state.abort.abort();
			waits.push(state.done);
		}
		if (this.maintenanceRunning) waits.push(this.maintenanceRunning);
		await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 15_000))]);
		fs.rmSync(this.lockFile, {force: true});
	}

	// ---------------------------------------------------------------- automatic cleanup

	/**
	 * Expires artifacts, idle uploaded revisions and idle project caches, then enforces the
	 * cache size limit when something may have grown it. Busy projects are always skipped;
	 * each deletion holds the project lock like the manual equivalents. Runs never overlap.
	 */
	maintain(): Promise<void> {
		if (this.maintenanceRunning) return this.maintenanceRunning;
		const run = (async () => {
			const step = async (name: string, fn: () => Promise<void>) => {
				try {
					await fn();
				} catch (err) {
					process.stderr.write(`remotion-mcp: automatic ${name} cleanup failed: ${this.redact((err as Error).message)}\n`);
				}
			};
			await step('artifact', () => this.artifacts.prune());
			if (this.shuttingDown) return;
			await step('upload', () => this.expireUploads());
			if (this.shuttingDown) return;
			await step('cache', () => this.expireCaches());
			if (this.shuttingDown || !this.cacheCapacityPending) return;
			this.cacheCapacityPending = false;
			await step('cache capacity', async () => {
				try {
					// Busy projects may have kept the total above the limit: check again next tick.
					if (!(await this.enforceCacheCapacity())) this.cacheCapacityPending = true;
				} catch (err) {
					this.cacheCapacityPending = true;
					throw err;
				}
			});
		})().finally(() => {
			this.maintenanceRunning = null;
			if (this.maintenanceRerun && !this.shuttingDown) {
				this.maintenanceRerun = false;
				void this.maintain();
			}
		});
		this.maintenanceRunning = run;
		return run;
	}

	/** Runs a pass now, or once more after the current one (whose size scan may predate the change). */
	private requestMaintenance() {
		if (this.maintenanceRunning) this.maintenanceRerun = true;
		else void this.maintain();
	}

	/** Marks a project as used now: its cache and (for uploads) the revision restart their idle period. */
	private touchProject(ref: {project: string | null; projectId: string}) {
		// Bookkeeping only: a failed write must not fail the request, and the two clocks are independent.
		const attempt = (what: string, fn: () => void) => {
			try {
				fn();
			} catch (err) {
				process.stderr.write(`remotion-mcp: could not record use of ${what} ${ref.projectId}: ${this.redact((err as Error).message)}\n`);
			}
		};
		attempt('project', () => this.registry.update(ref.projectId, {lastUsedAt: now()}));
		const project = ref.project;
		if (project?.startsWith('upload:')) attempt('uploaded revision', () => this.uploads.touch(project));
	}

	/** HTTP upload; any upload of a project also restarts the idle period of its dependency cache. */
	async receiveUpload(req: IncomingMessage, name: string) {
		const rec = await this.uploads.receive(req, name);
		this.touchProject({project: null, projectId: rec.projectId});
		return rec;
	}

	/** Logs and swallows one item's failure so it cannot stop cleanup of unrelated projects. */
	private async isolated<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
		try {
			return await fn();
		} catch (err) {
			process.stderr.write(`remotion-mcp: automatic cleanup of ${what} failed: ${this.redact((err as Error).message)}\n`);
			return null;
		}
	}

	/** Takes the project lock for a short maintenance operation; null when the project is busy. */
	private tryLock(projectId: string, operation: string): (() => void) | null {
		if (this.isProjectBusy(projectId)) return null;
		const opId = `op_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
		this.locks.set(projectId, {kind: 'operation', id: opId, operation});
		return () => {
			if (this.locks.get(projectId)?.id === opId) this.locks.delete(projectId);
			this.pump();
		};
	}

	private async expireUploads() {
		const hours = this.config.uploads.retentionHours;
		if (hours <= 0) return;
		const cutoff = Date.now() - hours * 3600_000;
		await this.uploads.sweepTrash();
		for (const {handle, projectId} of this.uploads.idleRevisions(cutoff)) {
			if (this.shuttingDown) return;
			const release = this.tryLock(projectId, 'expire_upload');
			if (!release) continue;
			try {
				await this.isolated(handle, () => this.uploads.expire(handle, cutoff));
			} finally {
				release();
			}
		}
		// The dependency cache of a project whose revisions all expired is unusable. Derived from
		// the stored records each pass, so a cleanup interrupted by a crash or error is retried.
		const cached = this.cachedProjects();
		const expired = this.uploads.expiredProjects(new Set(cached.map(p => p.projectId)));
		for (const {projectId} of cached) {
			if (this.shuttingDown) return;
			if (!expired.has(projectId) || this.uploads.hasLiveRevisions(projectId)) continue;
			await this.isolated(projectId, () => this.cleanCache(projectId, 'upload_removed', {ifBusy: 'skip'}));
		}
	}

	/** Project ids with a cache directory, oldest use first. Records without lastUsedAt start counting now. */
	private cachedProjects(): {projectId: string; lastUsed: number}[] {
		let names: string[] = [];
		try {
			names = fs.readdirSync(this.config.storage.projectsCacheDir);
		} catch {
			return [];
		}
		const out: {projectId: string; lastUsed: number}[] = [];
		for (const projectId of names) {
			if (!PROJECT_ID_RE.test(projectId)) continue;
			const rec = this.registry.get(projectId);
			// Unregistered directories are not ours to judge; manual cleanup refuses them as well.
			if (!rec) continue;
			if (!rec.lastUsedAt) {
				try {
					this.registry.update(projectId, {lastUsedAt: now()});
				} catch {
					// Counted as used now either way; the write is retried next pass.
				}
				out.push({projectId, lastUsed: Date.now()});
			} else {
				out.push({projectId, lastUsed: Date.parse(rec.lastUsedAt) || 0});
			}
		}
		return out.sort((a, b) => a.lastUsed - b.lastUsed);
	}

	private async expireCaches() {
		const hours = this.config.cache.retentionHours;
		if (hours <= 0) return;
		const cutoff = Date.now() - hours * 3600_000;
		for (const {projectId, lastUsed} of this.cachedProjects()) {
			if (this.shuttingDown || lastUsed >= cutoff) return;
			await this.isolated(projectId, () => this.cleanCache(projectId, 'expired', {ifBusy: 'skip', unusedSince: cutoff}));
		}
	}

	/**
	 * Soft limit: evicts least recently used idle caches, but never the most recently used one,
	 * so a project whose cache alone exceeds the limit stays prepared. Returns false when excess
	 * remains that a later pass could still remove (a candidate was busy or used meanwhile).
	 */
	private async enforceCacheCapacity(): Promise<boolean> {
		const max = this.config.cache.maxBytes;
		if (max <= 0) return true;
		const sizes = new Map<string, number>();
		const measuredAt = new Map<string, number>();
		let total = 0;
		const measure = (projectId: string) => treeSize(path.join(this.config.storage.projectsCacheDir, projectId)).catch(() => 0);
		for (const {projectId, lastUsed} of this.cachedProjects()) {
			const size = await measure(projectId);
			sizes.set(projectId, size);
			measuredAt.set(projectId, lastUsed);
			total += size;
		}
		let skipped = false;
		const tried = new Set<string>();
		for (;;) {
			if (this.shuttingDown) break;
			// Re-read before every eviction: caches may have been used, cleaned manually or removed
			// meanwhile. Gone caches leave the total, and every project tied for most recent use
			// among the survivors is kept.
			const current = this.cachedProjects().filter(p => sizes.has(p.projectId));
			const present = new Set(current.map(p => p.projectId));
			for (const id of [...sizes.keys()]) {
				if (!present.has(id)) {
					total -= sizes.get(id)!;
					sizes.delete(id);
				}
			}
			// A project used since it was measured may have grown or shrunk (e.g. its tmp/ was removed).
			for (const p of current) {
				if (p.lastUsed === measuredAt.get(p.projectId)) continue;
				const size = await measure(p.projectId);
				total += size - sizes.get(p.projectId)!;
				sizes.set(p.projectId, size);
				measuredAt.set(p.projectId, p.lastUsed);
			}
			if (total <= max) break;
			// Empty shells (e.g. an empty tmp/ left by a failed query) hold nothing worth protecting.
			const newest = current.filter(p => sizes.get(p.projectId)! > 0).at(-1)?.lastUsed;
			const next = current.find(p => p.lastUsed < newest! && !tried.has(p.projectId));
			if (!next) break;
			tried.add(next.projectId);
			// unusedSince: skip if the project was used after this ordering was taken.
			const result = await this.isolated(next.projectId, () => this.cleanCache(next.projectId, 'capacity', {ifBusy: 'skip', unusedSince: next.lastUsed + 1}));
			if (!result || result.status === 'partial') skipped = true;
			if (result?.status === 'partial') {
				total -= result.reclaimedBytes;
				sizes.set(next.projectId, Math.max(0, sizes.get(next.projectId)! - result.reclaimedBytes));
			}
		}
		return total <= max || !skipped;
	}

	private hasLeftoverTmp(projectId: string) {
		try {
			return fs.readdirSync(path.join(this.config.storage.projectsCacheDir, projectId, 'tmp')).length > 0;
		} catch (err) {
			// No tmp/ directory means nothing was left behind; anything else is treated as unsafe.
			return (err as NodeJS.ErrnoException).code !== 'ENOENT';
		}
	}

	/**
	 * Deletes one project's cache under its lock and records the outcome. With
	 * `ifBusy: 'skip'` a busy project returns null instead of failing.
	 */
	private async cleanCache(projectId: string, reason: 'manual' | 'expired' | 'capacity' | 'upload_removed', {ifBusy, unusedSince}: {ifBusy: 'skip' | 'throw'; unusedSince?: number}): Promise<CleanupResult | null> {
		const release = this.tryLock(projectId, reason === 'manual' ? 'cleanup_project' : 'expire_cache');
		if (!release) {
			if (ifBusy === 'skip') return null;
			throw new ToolError('PROJECT_BUSY', 'The project has queued or running operations; nothing was deleted', this.busyDetails(projectId));
		}
		try {
			const rec = this.registry.get(projectId);
			// Re-checked under the lock: a request may have used the project since it was listed.
			if (unusedSince !== undefined && rec?.lastUsedAt && Date.parse(rec.lastUsedAt) >= unusedSince) return null;
			// Operations remove their tmp/<op-id> when they end, and recovery removes it once their
			// processes are confirmed gone. A leftover entry while the project is idle can belong to
			// an orphan that outlived the restart which lost track of it: never delete automatically.
			if (reason !== 'manual' && this.hasLeftoverTmp(projectId)) {
				process.stderr.write(`remotion-mcp: automatic cache cleanup skipped ${projectId}: leftover tmp/ entries may belong to a running process; use cleanup_project once it has exited\n`);
				return null;
			}
			const result = await cleanProjectCache({
				projectsCacheDir: this.config.storage.projectsCacheDir,
				projectId,
				displayPrefix: `${RUNTIME_DIR_NAME}/cache/projects/${projectId}`,
			});
			if (rec) {
				this.registry.update(projectId, {
					lastPrepared: result.status === 'nothing_to_clean' ? rec.lastPrepared : null,
					lastCleanup: {status: result.status, at: now(), failures: result.failures, reason},
				});
			}
			return result;
		} finally {
			release();
		}
	}

	// ---------------------------------------------------------------- recovery (F18)

	/** Stops leftover managed processes; returns false when that cannot be confirmed. */
	private async reapProcess(rec: ProcessRecord): Promise<boolean> {
		const members = await processGroupMembers(rec.pgid);
		if (members.length === 0) return true;
		const start = await processStartTime(rec.pid);
		if (start && rec.startedAt && start !== rec.startedAt && members.includes(rec.pid)) {
			// The PID and its group were reused by an unrelated process: nothing of ours is left.
			return true;
		}
		return terminateGroup(rec.pgid);
	}

	private async recover() {
		const projectOf = (projectId: string) => this.registry.get(projectId)?.project ?? null;
		for (const job of this.store.all()) {
			if (isTerminal(job.status)) continue;
			if (job.status === 'queued') {
				this.store.update(job.jobId, {
					status: 'interrupted',
					finishedAt: now(),
					error: {code: 'INTERRUPTED', message: 'Service restarted before the job started; submit it again', details: {}},
				});
				this.touchProject(job);
				continue;
			}
			let blocked = false;
			if (job.process) {
				blocked = !(await this.reapProcess(job.process));
			}
			if (blocked) {
				this.locks.set(job.projectId, {kind: 'recovery', id: job.jobId});
				this.recoveryIssues.push({
					jobId: job.jobId,
					projectId: job.projectId,
					project: job.project,
					message: 'A process of the interrupted job could not be confirmed stopped; the project stays busy until it exits',
					pgid: job.process!.pgid,
				});
				this.store.update(job.jobId, {
					status: 'interrupted',
					finishedAt: now(),
					error: {
						code: 'INTERRUPTED',
						message: 'Service restarted while the job was running; a leftover process could not be confirmed stopped',
						details: {projectBusyUntilProcessExits: true},
					},
				});
				this.touchProject(job);
				continue;
			}
			const reconciled = job.publishing ? await this.reconcilePublish(job) : null;
			if (reconciled) {
				this.store.update(job.jobId, {
					status: 'succeeded',
					finishedAt: now(),
					artifact: reconciled,
					process: null,
					publishing: null,
					phase: null,
					warnings: [...job.warnings, 'Delivery was confirmed after a service restart'],
				});
			} else {
				this.store.update(job.jobId, {
					status: 'interrupted',
					finishedAt: now(),
					process: null,
					publishing: null,
					error: {
						code: 'INTERRUPTED',
						message: 'Service restarted while the job was running; it is not resumed automatically. Submit it again.',
						details: {phase: job.phase},
					},
				});
			}
			await removeTreeQuiet(opTmpDir(this.config, job.projectId, job.jobId));
			// The caller learns about the interruption only now; give it a full idle period to retry.
			this.touchProject(job);
		}

		const ops = readJsonFile<OperationRecord[]>(this.operationsFile) ?? [];
		for (const op of ops) {
			if (op.process && !(await this.reapProcess(op.process))) {
				this.locks.set(op.projectId, {kind: 'recovery', id: op.opId});
				this.recoveryIssues.push({
					jobId: null,
					projectId: op.projectId,
					project: op.project ?? projectOf(op.projectId),
					message: `A process of the interrupted ${op.operation} could not be confirmed stopped`,
					pgid: op.process.pgid,
				});
				continue;
			}
			await removeTreeQuiet(opTmpDir(this.config, op.projectId, op.opId));
			this.touchProject({project: op.project ?? projectOf(op.projectId), projectId: op.projectId});
		}
		this.persistOperations();
		if (this.recoveryIssues.length) {
			this.recoveryTimer = setInterval(() => void this.retryRecovery(), 10_000);
			this.recoveryTimer.unref();
		}
	}

	private async retryRecovery() {
		const remaining: typeof this.recoveryIssues = [];
		for (const issue of this.recoveryIssues) {
			const gone = (await processGroupMembers(issue.pgid)).length === 0 || (await terminateGroup(issue.pgid));
			if (gone) {
				if (this.locks.get(issue.projectId)?.kind === 'recovery') this.locks.delete(issue.projectId);
				this.touchProject({project: issue.project, projectId: issue.projectId});
			} else {
				remaining.push(issue);
			}
		}
		this.recoveryIssues = remaining;
		if (!remaining.length && this.recoveryTimer) {
			clearInterval(this.recoveryTimer);
			this.recoveryTimer = null;
		}
		this.pump();
	}

	/** Crash between "file published" and "job recorded": trust only a matching digest. */
	private async reconcilePublish(job: JobRecord): Promise<Artifact | null> {
		const pub = job.publishing!;
		if (pub.kind === 'download') return this.artifacts.recover(job.projectId, pub);
		let ref: ProjectRef;
		try {
			ref = this.parseProject(job.project);
			await this.assertOutputParentsSafe(ref, pub.output);
		} catch {
			return null;
		}
		const partialAbs = path.join(ref.absPath, pub.partial);
		const targetAbs = path.join(ref.absPath, pub.output);
		let artifact: Artifact | null = null;
		try {
			const st = await fsp.lstat(targetAbs);
			if (st.isFile()) {
				const actual = await sha256File(targetAbs);
				if (actual.sha256 === pub.sha256 && actual.bytes === pub.bytes) {
					artifact = {
						path: formatProjectPath(job.project, pub.output),
						output: pub.output,
						bytes: pub.bytes,
						sha256: pub.sha256,
						media: pub.media,
						publishedAt: st.mtime.toISOString(),
					};
				}
			}
		} catch {
			// target missing → not delivered
		}
		await fsp.unlink(partialAbs).catch(() => undefined);
		return artifact;
	}

	// ---------------------------------------------------------------- helpers

	private assertAcceptingWork() {
		if (this.shuttingDown) throw new ToolError('INTERRUPTED', 'Service is stopping; retry after it restarts');
	}

	/** `live` additionally requires an uploaded revision's files to exist (PROJECT_EXPIRED/NOT_FOUND otherwise). */
	private parseProject(project: unknown, {live = false}: {live?: boolean} = {}): ProjectRef {
		if (typeof project === 'string' && project.startsWith('upload:')) return live ? this.uploads.resolveLive(project) : this.uploads.resolve(project);
		return parseProjectPath(project, {allowedRoots: this.config.allowedRoots, homeDir: this.config.homeDir});
	}
	async deleteUpload(project: string) {
		const ref = this.uploads.resolve(project);
		// release() also pumps: jobs submitted while the lock was held must not wait for an unrelated event.
		const release = this.tryLock(ref.projectId, 'delete_upload');
		if (!release) throw new ToolError('PROJECT_BUSY', 'Project has active operations', this.busyDetails(ref.projectId));
		try {
			return await this.uploads.remove(project);
		} finally {
			release();
		}
	}

	private jobLog(jobId: string): JobLog {
		let log = this.logs.get(jobId);
		if (!log) {
			log = new JobLog(this.config.storage.logsDir, jobId, this.config.logs.maxBytesPerJob, () => this.baseRedactor);
			this.logs.set(jobId, log);
		}
		return log;
	}

	private persistOperations() {
		writeJsonAtomic(this.operationsFile, [...this.operations.values()]);
	}

	private busyDetails(projectId: string) {
		const holder = this.locks.get(projectId);
		const queued = this.queue.filter((id) => this.store.get(id)?.projectId === projectId);
		const jobIds = [...(holder?.kind === 'job' ? [holder.id] : []), ...queued];
		return {
			jobIds,
			operationIds: holder && holder.kind !== 'job' ? [holder.id] : [],
			operation: holder?.operation ?? (holder?.kind === 'recovery' ? 'recovery' : undefined),
		};
	}

	private isProjectBusy(projectId: string) {
		return this.locks.has(projectId) || this.queue.some((id) => this.store.get(id)?.projectId === projectId);
	}

	private validateInputProps(inputProps: unknown): Record<string, unknown> {
		if (inputProps === undefined || inputProps === null) return {};
		if (typeof inputProps !== 'object' || Array.isArray(inputProps)) {
			throw new ToolError('INVALID_ARGUMENT', 'inputProps must be a JSON object', {field: 'inputProps'});
		}
		let serialized: string;
		try {
			serialized = JSON.stringify(inputProps);
		} catch (err) {
			throw new ToolError('INVALID_ARGUMENT', 'inputProps must be JSON-serializable', {reason: (err as Error).message});
		}
		if (Buffer.byteLength(serialized) > MAX_INPUT_PROPS_BYTES) {
			throw new ToolError('INVALID_ARGUMENT', 'inputProps is too large', {maxBytes: MAX_INPUT_PROPS_BYTES});
		}
		return JSON.parse(serialized) as Record<string, unknown>;
	}

	private async assertEntryOnDisk(ref: ProjectRef, entry: string) {
		try {
			const st = await fsp.lstat(path.join(ref.absPath, entry));
			if (!st.isFile()) throw new Error('not a file');
		} catch {
			throw new ToolError('ENTRY_NOT_FOUND', 'Entry file not found in the project', {entry});
		}
	}

	/** Rejects a symlinked `out/` (or deeper) early; the publish step re-checks. */
	private async assertOutputParentsSafe(ref: ProjectRef, outputRel: string) {
		const segments = outputRel.split('/').slice(0, -1);
		let current = ref.absPath;
		for (const seg of segments) {
			current = path.join(current, seg);
			const st = await fsp.lstat(current).catch(() => null);
			if (!st) return;
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new ToolError('OUTPUT_PATH_INVALID', 'output directory must be a real directory inside the project', {output: outputRel});
			}
		}
	}

	private outputKey(projectId: string, outputRel: string) {
		return `${projectId}:${outputRel.normalize('NFC')}`;
	}

	private makeContext(
		opId: string,
		signal: AbortSignal,
		ref: ProjectRef,
		sink: {
			log: (line: string) => void;
			tail: () => string[];
			progress?: (phase: Phase, p?: PhaseProgress) => void;
			trackProcess?: (r: ProcessRecord | null) => void;
		},
	): {ctx: OpContext; redactor: () => Redactor} {
		const realProject = (() => {
			try {
				return fs.realpathSync(ref.absPath);
			} catch {
				return ref.absPath;
			}
		})();
		let redactor = this.baseRedactor.with([
			{from: ref.absPath, to: ref.project},
			{from: realProject, to: ref.project},
		]);
		const ctx: OpContext = {
			opId,
			signal,
			log: sink.log,
			tail: sink.tail,
			progress: (phase, p) => sink.progress?.(phase, p),
			trackProcess: (r) => sink.trackProcess?.(r),
			redact: (t) => redactor.apply(t),
			addRedactionRules: (rules) => {
				const expanded: PathRule[] = [];
				for (const r of rules) {
					expanded.push(r);
					try {
						const real = fs.realpathSync(r.from);
						if (real !== r.from) expanded.push({from: real, to: r.to});
					} catch {
						// not created yet
					}
				}
				redactor = redactor.with(expanded);
			},
		};
		return {ctx, redactor: () => redactor};
	}

	private redactPayload(payload: ErrorPayload, redactor: Redactor): ErrorPayload {
		try {
			return JSON.parse(redactor.apply(JSON.stringify(payload))) as ErrorPayload;
		} catch {
			return {code: payload.code, message: redactor.apply(payload.message), details: {}};
		}
	}

	// ---------------------------------------------------------------- tools

	/** Toolchain probes spawn node, npm and the global remotion CLI; cache them briefly. */
	private toolchainProbe: {at: number; value: Promise<{tc: Awaited<ReturnType<typeof probeToolchain>>; globalCli: Record<string, unknown>}>} | null = null;
	private probeServerToolchain() {
		if (this.toolchainProbe && Date.now() - this.toolchainProbe.at < SERVER_INFO_PROBE_TTL_MS) return this.toolchainProbe.value;
		const value = (async () => {
			const tc = await probeToolchain(this.config);
			const globalCliPath = which('remotion');
			let globalCli: Record<string, unknown> = {status: 'missing', diagnosticOnly: true, usedForRendering: false};
			if (globalCliPath) {
				const res = await execQuick(globalCliPath, ['--help'], {timeoutMs: 15_000, env: tc.env, cwd: os.tmpdir()});
				const m = /@remotion\/cli\s+(\S+)/.exec(res.stdout + res.stderr);
				globalCli = {
					status: m ? 'available' : 'failed',
					version: m?.[1] ?? null,
					diagnosticOnly: true,
					usedForRendering: false,
				};
			}
			return {tc, globalCli};
		})();
		const entry = {at: Date.now(), value};
		this.toolchainProbe = entry;
		value.catch(() => { if (this.toolchainProbe === entry) this.toolchainProbe = null; });
		return value;
	}

	async serverInfo(): Promise<ServerInfo> {
		const {tc, globalCli} = await this.probeServerToolchain();
		const storage = this.config.storage;
		const writable = (dir: string) => {
			const probe = path.join(dir, `.write-probe-${crypto.randomBytes(4).toString('hex')}`);
			try {
				fs.writeFileSync(probe, 'ok');
				fs.rmSync(probe);
				return {writable: true as const};
			} catch (err) {
				return {writable: false as const, error: (err as NodeJS.ErrnoException).code ?? 'error'};
			}
		};
		let freeBytes: number | null = null;
		try {
			const s = fs.statfsSync(storage.runtimeDir);
			freeBytes = s.bavail * s.bsize;
		} catch {
			freeBytes = null;
		}
		const cpus = os.cpus();
		return {
			server: {name: SERVER_NAME, version: SERVER_VERSION, startedAt: this.startedAt},
			platform: {
				os: process.platform,
				release: os.release(),
				arch: process.arch,
				cpuModel: cpus[0]?.model ?? null,
				cpuCount: cpus.length,
				totalMemoryBytes: os.totalmem(),
			},
			toolchain: {
				node: tc.node,
				npm: tc.npm,
				projectRenderCli: {
					source: 'project-local',
					description: 'Each project renders with node_modules/@remotion/cli from its own server workspace, installed by prepare_project from package-lock.json',
				},
				globalRemotionCli: globalCli,
			},
			browser: {...this.browser.status(), lastRenderGpu: readJsonFile(path.join(this.config.storage.stateDir, 'last-render-gpu.json'))},
			fileTransfer: fileTransferInfo(this.config),
			storage: {
				workingDirectory: '<service-dir>',
				artifacts: {location: 'artifacts/', authentication: 'none', ...this.config.artifacts},
				uploadedProjects: {location: `${RUNTIME_DIR_NAME}/data/projects/`, ...this.config.uploads},
				defaultDelivery: this.config.defaultDelivery,
				cache: {location: `${RUNTIME_DIR_NAME}/cache/`, ...this.config.cache, ...writable(storage.cacheDir)},
				data: {location: `${RUNTIME_DIR_NAME}/data/`, ...writable(storage.dataDir)},
				freeBytes,
				warnings: this.storageWarnings(),
			},
			allowedRoots: this.config.allowedRoots,
			limits: {
				maxConcurrentJobs: this.config.maxConcurrentJobs,
				renderConcurrency: this.config.renderConcurrency,
				timeoutsMs: this.config.timeouts,
			},
			jobs: {queued: this.queue.length, running: this.running.size},
			recoveryIssues: this.recoveryIssues.map(({pgid: _pgid, ...rest}) => rest),
		};
	}

	pendingArtifactStatus(downloadPath: string) {
		const job = this.store.get(downloadPath.split('/')[3]);
		if (!job || isTerminal(job.status) || job.params.delivery !== 'download' || !job.params.output) return null;
		const expected = encodeArtifactPath(`${job.projectId}/${job.jobId}/${job.params.output}`);
		return expected === downloadPath ? job.status : null;
	}

	async submit(type: JobType, args: {
		project: unknown;
		entry: unknown;
		compositionId?: unknown;
		frame?: unknown;
		inputProps?: unknown;
		output?: unknown;
	} & Record<string, unknown>) {
		this.assertAcceptingWork();
		const ref = this.parseProject(args.project, {live: true});
		// Same tick as the live check: expiry re-checks lastUsedAt under its lock and backs off.
		this.touchProject(ref);
		const entry = parseRelativePath(args.entry, 'entry');
		await assertProjectOnDisk(ref, this.config.homeDir);
		await this.assertEntryOnDisk(ref, entry);
		const params: JobParams = {entry, ...(type === 'prepare' ? {} : parseRenderOptions(type, args))};
		if (params.concurrency !== undefined) {
			const max = Math.min(os.availableParallelism(), this.config.renderConcurrency ?? Infinity);
			if (params.concurrency > max) throw new ToolError('INVALID_ARGUMENT', `concurrency must not exceed ${max}`, {max});
		}
		let outputRel: string | null = null;
		if (type !== 'prepare') {
			const delivery = args.delivery ?? this.config.defaultDelivery;
			if (delivery !== 'download' && delivery !== 'shared') throw new ToolError('INVALID_ARGUMENT', 'delivery must be download or shared');
			if (delivery === 'download' && args.overwrite !== undefined) throw new ToolError('INVALID_ARGUMENT', 'Download artifacts are immutable; overwrite is a client-side option');
			if (delivery === 'shared' && ref.project.startsWith('upload:')) throw new ToolError('INVALID_ARGUMENT', 'Uploaded projects use download delivery');
			params.delivery = delivery;
			if (typeof args.compositionId !== 'string' || args.compositionId.trim() === '') {
				throw new ToolError('INVALID_ARGUMENT', 'compositionId is required', {field: 'compositionId'});
			}
			params.compositionId = args.compositionId;
			params.inputProps = this.validateInputProps(args.inputProps);
			const renderFormat = {h264: ['video', '.mp4'], prores: ['video', '.mov'], wav: ['audio', '.wav']} as const;
			const [basename, extension] = type === 'render' ? renderFormat[params.codec ?? 'h264'] : [type === 'contact' ? 'contact-sheet' : 'still', '.png'] as const;
			outputRel = parseOutputPath(args.output ?? `out/${basename}${extension}`, extension);
			params.output = outputRel;
			if (type === 'still') {
				const frame = args.frame ?? 0;
				if (typeof frame !== 'number' || !Number.isSafeInteger(frame) || frame < 0) {
					throw new ToolError('INVALID_ARGUMENT', 'frame must be a non-negative integer', {field: 'frame'});
				}
				params.frame = frame;
			}
			if (delivery === 'shared') {
				await this.assertOutputParentsSafe(ref, outputRel);
				await assertOutputTarget(ref.absPath, outputRel, params.overwrite);
				const holder = this.outputs.get(this.outputKey(ref.projectId, outputRel));
				if (holder) throw new ToolError('OUTPUT_EXISTS', 'Another active job already targets this output', {output: outputRel, jobId: holder});
			}
		}
		this.registry.register(ref.projectId, ref.project);
		this.touchProject(ref);
		const job = this.store.create({
			jobId: newJobId(),
			type,
			project: ref.project,
			projectId: ref.projectId,
			params,
			status: 'queued',
			phase: null,
			progress: null,
			startedAt: null,
			finishedAt: null,
			cancelRequested: false,
			error: null,
			result: null,
			artifact: null,
			process: null,
			publishing: null,
			warnings: [],
		});
		if (outputRel && params.delivery === 'shared') this.outputs.set(this.outputKey(ref.projectId, outputRel), job.jobId);
		this.jobLog(job.jobId).append(`Job ${job.jobId} (${type}) accepted for ${ref.project}`);
		let position = this.queue.length;
		if (type === 'still' || type === 'contact') {
			// Pass newly queued renders, preserving prepare barriers and preview order.
			// Older renders keep their place even under a continuous stream of previews.
			const cutoff = Date.now() - PREVIEW_PRIORITY_WINDOW_MS;
			while (position > 0) {
				const ahead = this.store.get(this.queue[position - 1]);
				if (ahead?.type !== 'render' || Date.parse(ahead.createdAt) <= cutoff) break;
				position--;
			}
		}
		this.queue.splice(position, 0, job.jobId);
		setImmediate(() => this.pump());
		return {jobId: job.jobId, status: job.status, queuePosition: position + 1, type, project: ref.project, createdAt: job.createdAt};
	}

	private pump() {
		if (this.shuttingDown) return;
		for (const jobId of [...this.queue]) {
			if (this.running.size >= this.config.maxConcurrentJobs) break;
			const job = this.store.get(jobId);
			if (!job) continue;
			if (this.locks.has(job.projectId)) continue;
			this.queue.splice(this.queue.indexOf(jobId), 1);
			this.locks.set(job.projectId, {kind: 'job', id: jobId});
			this.startJob(job);
		}
	}

	private finishJob(jobId: string, status: JobStatus, patch: Partial<JobRecord>) {
		const job = this.store.get(jobId);
		if (!job || isTerminal(job.status)) return;
		this.store.update(jobId, {...patch, status, finishedAt: now(), process: null, timing: this.timings.get(jobId)?.snapshot(true) ?? job.timing});
		if (job.params.output) {
			const key = this.outputKey(job.projectId, job.params.output);
			if (this.outputs.get(key) === jobId) this.outputs.delete(key);
		}
		this.jobLog(jobId).append(`Job finished: ${status}${patch.error ? ` (${patch.error.code})` : ''}`);
	}

	private startJob(job: JobRecord) {
		let ref: ProjectRef;
		try {
			// Re-resolved at start: an uploaded revision's state may have vanished while queued.
			ref = this.parseProject(job.project, {live: true});
		} catch (err) {
			const payload = this.redactPayload(toErrorPayload(err), this.baseRedactor);
			this.jobLog(job.jobId).append(`Error ${payload.code}: ${payload.message}`);
			this.finishJob(job.jobId, 'failed', {error: payload, publishing: null});
			if (this.locks.get(job.projectId)?.id === job.jobId) this.locks.delete(job.projectId);
			setImmediate(() => this.pump());
			return;
		}
		const abort = new AbortController();
		let resolveDone!: () => void;
		const state: RunState = {abort, committing: false, committed: false, done: new Promise((r) => (resolveDone = r)), reason: null};
		this.running.set(job.jobId, state);
		const timing = new JobTiming();
		this.timings.set(job.jobId, timing);
		this.store.update(job.jobId, {status: 'running', startedAt: now(), phase: 'snapshot', progress: {phase: 'snapshot', ratio: 0}});
		let log = this.jobLog(job.jobId);
		const {ctx, redactor} = this.makeContext(job.jobId, abort.signal, ref, {
			log: (line) => log.append(line),
			tail: () => log.tail(40),
			progress: (phase, p) => {
				const current = this.store.get(job.jobId);
				if (!current || isTerminal(current.status)) return;
				const phaseChanged = current.phase !== phase;
				const last = this.lastPersist.get(job.jobId) ?? 0;
				const persist = phaseChanged || Date.now() - last > PROGRESS_PERSIST_MS;
				if (persist) this.lastPersist.set(job.jobId, Date.now());
				if (phaseChanged) log.append(`--- phase: ${phase}`);
				timing.update(phase, p);
				this.store.update(job.jobId, {phase, progress: {phase, ...p}, timing: timing.snapshot()}, {persist});
			},
			trackProcess: (r) => {
				const current = this.store.get(job.jobId);
				if (current && !isTerminal(current.status)) this.store.update(job.jobId, {process: r});
			},
		});
		// Job logs redact with the job-specific rules (project, workspace, temp dir) from now on.
		log = new JobLog(this.config.storage.logsDir, job.jobId, this.config.logs.maxBytesPerJob, redactor);
		this.logs.set(job.jobId, log);
		log.append('--- phase: snapshot');

		const tmp = opTmpDir(this.config, job.projectId, job.jobId);
		const run = async () => {
			try {
				await fsp.mkdir(tmp, {recursive: true});
				ctx.addRedactionRules([{from: tmp, to: '<job-tmp>'}]);
				if (job.type === 'prepare') {
					const result = await this.runPrepare(job, ref, tmp, ctx);
					return {result, artifact: null};
				}
				const artifact = await this.runRender(job, ref, tmp, ctx, state);
				return {result: this.store.get(job.jobId)?.result ?? null, artifact};
			} finally {
				await removeTreeQuiet(tmp);
			}
		};
		// Called in the same tick as finishJob: a caller that sees the terminal status can use
		// the project at once (cleanup_project, list_compositions) without PROJECT_BUSY.
		const releaseLock = () => {
			if (this.locks.get(job.projectId)?.id === job.jobId) this.locks.delete(job.projectId);
		};

		void run()
			.then(
				({result, artifact}) => {
					this.finishJob(job.jobId, 'succeeded', {
						result,
						artifact,
						phase: null,
						progress: null,
						publishing: null,
					});
					if (job.type === 'prepare' && result) {
						this.registry.update(job.projectId, {
							lastPrepared: {
								environmentKey: String(result.environmentKey),
								projectVersion: String(result.projectVersion),
								jobId: job.jobId,
								at: now(),
							},
						});
					}
					releaseLock();
				},
				(err) => {
					const payload = this.redactPayload(toErrorPayload(err), redactor());
					if (state.reason === 'shutdown') {
						this.finishJob(job.jobId, 'interrupted', {
							error: {code: 'INTERRUPTED', message: 'Service stopped while the job was running; submit it again', details: {}},
							publishing: null,
						});
					} else if (abort.signal.aborted && !state.committed) {
						this.finishJob(job.jobId, 'cancelled', {
							error: {code: 'JOB_CANCELLED', message: 'Job was cancelled', details: {phase: this.store.get(job.jobId)?.phase}},
							publishing: null,
						});
					} else {
						log.append(`Error ${payload.code}: ${payload.message}`);
						this.finishJob(job.jobId, 'failed', {error: payload, publishing: null});
					}
					releaseLock();
				},
			)
			.finally(() => {
				releaseLock();
				// Idle time starts when work ends, not when a long render was submitted.
				this.touchProject(ref);
				// Every job syncs sources into the cache and may grow it; checked on the next pass.
				this.cacheCapacityPending = true;
				this.running.delete(job.jobId);
				this.lastPersist.delete(job.jobId);
				this.timings.delete(job.jobId);
				resolveDone();
				pruneLogs(this.config.storage.logsDir, this.config.logs.maxJobLogs, new Set([...this.running.keys(), ...this.queue]));
				this.pump();
				// A finished prepare may have grown the cache past its limit.
				if (job.type === 'prepare' && this.config.cache.maxBytes > 0) this.requestMaintenance();
			});
	}

	private async runPrepare(job: JobRecord, ref: ProjectRef, tmp: string, ctx: OpContext) {
		ctx.progress('snapshot', {ratio: 0});
		const snapshot = await takeSnapshot({
			projectAbs: ref.absPath,
			destDir: path.join(tmp, 'snapshot'),
			limits: this.config.snapshot,
			signal: ctx.signal,
		});
		assertEntryInSnapshot(snapshot, job.params.entry);
		ctx.log(`Snapshot ${snapshot.digest.slice(0, 16)}: ${snapshot.files.length} files, ${snapshot.totalBytes} bytes`);
		ctx.progress('snapshot', {ratio: 1});

		ctx.progress('install', {step: 'toolchain', ratio: 0});
		const toolchain = await probeToolchain(this.config);
		requireToolchain(toolchain);
		const ws = await prepareWorkspace({config: this.config, projectId: job.projectId, snapshot, toolchain, ctx});
		if (ws.warnings.length) this.store.update(job.jobId, {warnings: ws.warnings});
		const browser = await this.browser.ensure({ws: ws.workspace, toolchain, ctx});
		return {
			projectVersion: snapshot.digest,
			files: snapshot.files.length,
			totalBytes: snapshot.totalBytes,
			environmentKey: ws.environmentKey,
			dependenciesReused: ws.dependenciesReused,
			versions: ws.marker.versions,
			runtime: {
				platform: ws.descriptor.platform,
				arch: ws.descriptor.arch,
				nodeVersion: toolchain.node.version ?? null,
				nodeAbi: ws.descriptor.nodeAbi,
				npmVersion: ws.descriptor.npmVersion,
			},
			browser: {mode: browser.mode, version: browser.version},
			warnings: ws.warnings,
		};
	}

	private async runRender(job: JobRecord, ref: ProjectRef, tmp: string, ctx: OpContext, state: RunState): Promise<Artifact> {
		const {params} = job;
		ctx.progress('snapshot', {ratio: 0});
		const snapshot = await takeSnapshot({
			projectAbs: ref.absPath,
			destDir: path.join(tmp, 'snapshot'),
			limits: this.config.snapshot,
			signal: ctx.signal,
		});
		assertEntryInSnapshot(snapshot, params.entry);
		ctx.log(`Snapshot ${snapshot.digest.slice(0, 16)}: ${snapshot.files.length} files`);
		ctx.progress('snapshot', {ratio: 1});

		const toolchain = await probeToolchain(this.config);
		requireToolchain(toolchain);
		const ready = requireReadyWorkspace({config: this.config, projectId: job.projectId, snapshot, toolchain});
		ctx.addRedactionRules([{from: ready.workspace, to: ''}]);
		verifyRemotionPackages(ready.workspace, snapshot.packageJson);
		const browserExecutable = this.browser.requireExecutable();
		await syncSource(snapshot.dir, ready.workspace);
		if (ctx.signal.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');

		const bundleDir = path.join(tmp, 'bundle');
		await bundle({ws: ready.workspace, entry: params.entry, outDir: bundleDir, toolchain, config: this.config, ctx});

		const renderDir = path.join(tmp, 'render');
		await fsp.mkdir(renderDir, {recursive: true});
		const propsFile = await writePropsFile(tmp, params.inputProps ?? {});
		const outFile = path.join(renderDir, job.type === 'render' ? `render${path.extname(params.output!).toLowerCase()}` : 'still.png');
		const instrument = await instrumentBrowser(tmp, browserExecutable, toolchain, params.gl);
		let composition: CompositionInfo | undefined;
		if (job.type === 'render' && (params.frameRange || params.scale !== undefined)) {
			ctx.progress('render', {step: 'metadata'});
			const comps = await listCompositions({ws: ready.workspace, serveUrl: bundleDir, inputProps: params.inputProps ?? {}, browserExecutable, toolchain, ctx, timeoutMs: this.config.timeouts.compositionsMs, gl: params.gl});
			composition = comps.find(c => c.id === params.compositionId);
			if (!composition) throw new ToolError('COMPOSITION_NOT_FOUND', 'The requested composition does not exist');
			if (params.frameRange && params.frameRange[1] >= composition.durationInFrames) throw new ToolError('FRAME_OUT_OF_RANGE', 'frameRange exceeds the resolved composition duration', {frameRange: params.frameRange, durationInFrames: composition.durationInFrames});
			if (params.scale !== undefined) {
				const width = composition.width * params.scale;
				const height = composition.height * params.scale;
				if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || ((params.pixelFormat ?? 'yuv420p').includes('420') && (width % 2 !== 0 || height % 2 !== 0)) || ((params.pixelFormat ?? '').includes('422') && width % 2 !== 0)) {
					throw new ToolError('INVALID_ARGUMENT', 'scale produces dimensions incompatible with the selected pixel format', {width, height});
				}
			}
		}
		const common = {
			ws: ready.workspace,
			serveUrl: bundleDir,
			compositionId: params.compositionId!,
			outFile,
			propsFile,
			browserExecutable: instrument.browserExecutable,
			env: instrument.env,
			options: params,
			toolchain,
			config: this.config,
			ctx,
		};
		if (job.type === 'still') {
			await renderStill({...common, frame: params.frame ?? 0});
		} else if (job.type === 'contact') {
			const framesDir = path.join(tmp, 'frames');
			const meta = await renderContact({...common, options: params as ContactOptions, inputProps: params.inputProps ?? {}, outDir: framesDir});
			ctx.progress('verify', {step: 'assemble', ratio: 0});
			const failedFrames = meta.failedFrames.map(({frame, error}) => ({frame, error: ctx.redact(error)}));
			const cells = await assembleContact({
				dir: framesDir, output: outFile, frames: params.frames!, columns: params.columns ?? 3,
				fps: meta.fps, failedFrames: new Set(failedFrames.map(f => f.frame)),
			});
			const warnings = failedFrames.length
				? [...job.warnings, `${failedFrames.length} contact sheet frame(s) failed; see result.failedFrames in details`]
				: job.warnings;
			this.store.update(job.jobId, {result: {cells, partial: failedFrames.length > 0, failedFrames}, warnings});
		} else {
			await renderVideo({...common, onRetry: warning => this.store.update(job.jobId, {warnings: [...job.warnings, warning]})});
		}
		if (!fs.existsSync(outFile)) {
			throw new ToolError('RENDER_FAILED', 'Renderer exited successfully but produced no file', {log: ctx.tail()});
		}

		ctx.progress('verify', {ratio: 0});
		const media = job.type !== 'render'
			? await verifyPng(outFile)
			: await verifyMedia({file: outFile, ws: ready.workspace, toolchain, config: this.config, ctx, expected: {
				codec: params.codec ?? 'h264', pixelFormat: params.pixelFormat,
				proResProfile: params.codec === 'prores' ? params.proResProfile : undefined,
				...(params.frameRange ? {frames: params.frameRange[1] - params.frameRange[0] + 1} : {}),
				...(params.codec === 'wav' && composition ? {fps: composition.fps} : {}),
				...(params.scale !== undefined && composition ? {width: composition.width * params.scale, height: composition.height * params.scale} : {}),
			}});
		const gpu = JSON.parse(ctx.redact(JSON.stringify(await instrument.read())));
		const {inputProps: _props, ...requestedOptions} = params;
		this.store.update(job.jobId, {result: {...this.store.get(job.jobId)?.result, projectVersion: snapshot.digest, requestedOptions, gpu}});
		writeJsonAtomic(path.join(this.config.storage.stateDir, 'last-render-gpu.json'), {jobId: job.jobId, project: job.project, ...gpu});
		ctx.log(`Verified ${media.format.toUpperCase()}: ${JSON.stringify(media)}`);
		ctx.progress('verify', {ratio: 1});
		if (ctx.signal.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');

		if (params.delivery === 'download') {
			ctx.progress('publish', {step: 'store', ratio: 0});
			const artifact = await this.artifacts.commit({jobId: job.jobId, projectId: job.projectId, output: params.output!, source: outFile, media,
				record: rec => this.store.update(job.jobId, {publishing: rec}),
				beforeCommit: () => { if (ctx.signal.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled before artifact commit'); state.committing = true; },
			});
			state.committed = true;
			ctx.progress('publish', {step: 'stored', ratio: 1});
			ctx.log(`Stored ${artifact.downloadPath} (${artifact.bytes} bytes, sha256 ${artifact.sha256})`);
			return artifact;
		}
		const artifact = await publishArtifact({
			jobId: job.jobId,
			projectAbs: ref.absPath,
			project: ref.project,
			outputRel: params.output!,
			sourceFile: outFile,
			media,
			overwrite: params.overwrite,
			ctx,
			recordPublishing: (rec) => this.store.update(job.jobId, {publishing: rec}),
			beforeCommit: () => {
				// Single-threaded: no await between this check and setting `committing`.
				if (ctx.signal.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled before delivery');
				state.committing = true;
			},
		});
		state.committed = true;
		ctx.log(`Published ${artifact.path} (${artifact.bytes} bytes, sha256 ${artifact.sha256})`);
		return artifact;
	}

	getJob(jobId: unknown, logCursor?: number, maxLogBytes?: number, view?: 'summary' | 'details') {
		if (typeof jobId !== 'string') throw new ToolError('INVALID_ARGUMENT', 'jobId is required');
		const job = this.store.get(jobId);
		if (!job) throw new ToolError('JOB_NOT_FOUND', 'No job with this ID', {jobId});
		if (view !== undefined && view !== 'summary' && view !== 'details') throw new ToolError('INVALID_ARGUMENT', 'Unknown job view');
		if (view === 'summary' && (logCursor !== undefined || maxLogBytes !== undefined)) throw new ToolError('INVALID_ARGUMENT', 'summary view cannot be combined with log parameters');
		const summary = view === 'summary' || (view === undefined && logCursor === undefined && maxLogBytes === undefined);
		const log = this.jobLog(jobId).read(summary ? Number.MAX_SAFE_INTEGER : logCursor ?? 0, summary ? 1 : maxLogBytes ?? 8192);
		const queuePosition = job.status === 'queued' ? this.queue.indexOf(jobId) + 1 || null : null;
		const {inputProps: _inputProps, ...params} = job.params;
		const result = summary && job.result ? Object.fromEntries(Object.entries(job.result).filter(([k]) => ['environmentKey', 'projectVersion', 'dependenciesReused', 'partial', 'runtime', 'browser', 'gpu'].includes(k))) : job.result;
		if (summary && result?.gpu && typeof result.gpu === 'object') {
			result.gpu = Object.fromEntries(Object.entries(result.gpu).filter(([k]) => ['source', 'renderer', 'acceleration', 'glRequested', 'reason'].includes(k)));
		}
		const diagnostics = job.error?.details.diagnostics;
		const errorLines = Array.isArray(diagnostics) && diagnostics.length ? diagnostics : job.error?.details.log;
		const error = summary && job.error ? {code: job.error.code, message: boundedText(job.error.message, 512), details: {
			phase: job.error.details.phase,
			timeoutScope: job.error.details.timeoutScope,
			...(typeof job.error.details.hint === 'string' ? {hint: boundedText(job.error.details.hint, 512)} : {}),
			diagnostics: boundedText((Array.isArray(errorLines) ? errorLines : []).filter(v => typeof v === 'string' && !/^\s*at\s/.test(v)).slice(-5).join('\n'), 2048).split('\n').filter(Boolean),
		}} : job.error;
		const response = {
			jobId: job.jobId,
			type: job.type,
			project: job.project,
			status: job.status,
			phase: job.phase,
			progress: job.progress,
			queuePosition,
			params: summary || !_inputProps ? params : {...params, inputProps: _inputProps},
			...(_inputProps ? {inputPropsSha256: crypto.createHash('sha256').update(JSON.stringify(_inputProps)).digest('hex')} : {}),
			createdAt: job.createdAt,
			startedAt: job.startedAt,
			finishedAt: job.finishedAt,
			cancelRequested: job.cancelRequested,
			result,
			artifact: job.artifact,
			error,
			warnings: summary ? job.warnings.slice(-5).map(v => boundedText(v, 256)) : job.warnings,
			log,
			view: summary ? 'summary' : 'details',
			updatedAt: job.updatedAt,
			revision: job.revision ?? 0,
			timing: isTerminal(job.status) ? job.timing ? {...job.timing, renderFps: null, frameEtaSeconds: null} : null : this.timings.get(job.jobId)?.snapshot() ?? null,
		};
		if (summary && Buffer.byteLength(JSON.stringify(response, null, 2)) > 8192) {
			response.result = null;
			response.params = {entry: job.params.entry};
			response.warnings = ['Summary shortened; use view:details for full metadata'];
		}
		return response;
	}

	async queryJob(a: JobQuery, signal?: AbortSignal) {
		const initial = this.getJob(a.jobId, a.logCursor, a.maxLogBytes, a.view);
		const waitMs = a.waitMs ?? 0;
		if (!Number.isSafeInteger(waitMs) || waitMs < 0 || waitMs > 20_000 || (a.sinceRevision !== undefined && (!Number.isSafeInteger(a.sinceRevision) || a.sinceRevision < 0))) throw new ToolError('INVALID_ARGUMENT', 'waitMs must be 0..20000 and sinceRevision must be a non-negative safe integer');
		const deadline = performance.now() + waitMs;
		const revision = a.sinceRevision ?? initial.revision;
		while (!signal?.aborted && performance.now() < deadline) {
			const job = this.store.get(a.jobId)!;
			if (isTerminal(job.status)) break;
			if (a.waitFor === 'phase' && (job.phase !== initial.phase || job.status !== initial.status)) break;
			if ((a.waitFor ?? 'revision') === 'revision' && (job.revision ?? 0) !== revision) break;
			await delay(Math.max(1, Math.min(100, deadline - performance.now())), undefined, {signal}).catch(() => undefined);
		}
		return this.getJob(a.jobId, a.logCursor, a.maxLogBytes, a.view);
	}

	async cancelJob(jobId: unknown) {
		if (typeof jobId !== 'string') throw new ToolError('INVALID_ARGUMENT', 'jobId is required');
		const job = this.store.get(jobId);
		if (!job) throw new ToolError('JOB_NOT_FOUND', 'No job with this ID', {jobId});
		if (isTerminal(job.status)) {
			return {jobId, accepted: false, status: job.status, reason: `job already ${job.status}`};
		}
		if (job.status === 'queued') {
			const idx = this.queue.indexOf(jobId);
			if (idx !== -1) this.queue.splice(idx, 1);
			this.store.update(jobId, {cancelRequested: true});
			this.finishJob(jobId, 'cancelled', {error: {code: 'JOB_CANCELLED', message: 'Job was cancelled before it started', details: {}}});
			this.pump();
			return {jobId, accepted: true, status: this.store.get(jobId)!.status};
		}
		const state = this.running.get(jobId);
		if (!state) return {jobId, accepted: false, status: job.status, reason: 'job is not running in this process'};
		if (state.committing) {
			return {jobId, accepted: false, status: job.status, reason: 'the artifact is already being committed'};
		}
		this.store.update(jobId, {cancelRequested: true});
		this.jobLog(jobId).append('Cancellation requested');
		state.reason = 'cancel';
		state.abort.abort();
		await Promise.race([state.done, new Promise((r) => setTimeout(r, CANCEL_WAIT_MS))]);
		return {jobId, accepted: true, status: this.store.get(jobId)!.status};
	}

	/** Short synchronous operation holding the project lock (list_compositions). */
	async listCompositions(args: {project: unknown; entry: unknown; inputProps?: unknown; gl?: unknown}): Promise<{project: string; projectVersion: string; compositions: CompositionInfo[]}> {
		this.assertAcceptingWork();
		const ref = this.parseProject(args.project, {live: true});
		this.touchProject(ref);
		const entry = parseRelativePath(args.entry, 'entry');
		const inputProps = this.validateInputProps(args.inputProps);
		const parsedGl = glSchema.optional().safeParse(args.gl);
		if (!parsedGl.success) throw new ToolError('INVALID_ARGUMENT', 'Unsupported gl renderer');
		const gl = parsedGl.data;
		await assertProjectOnDisk(ref, this.config.homeDir);
		await this.assertEntryOnDisk(ref, entry);
		this.registry.register(ref.projectId, ref.project);
		this.touchProject(ref);
		if (this.isProjectBusy(ref.projectId)) {
			throw new ToolError('PROJECT_BUSY', 'The project has queued or running operations', this.busyDetails(ref.projectId));
		}
		const opId = `op_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
		this.locks.set(ref.projectId, {kind: 'operation', id: opId, operation: 'list_compositions'});
		const op: OperationRecord = {opId, projectId: ref.projectId, project: ref.project, operation: 'list_compositions', process: null};
		this.operations.set(opId, op);
		try {
			this.persistOperations();
		} catch (err) {
			this.operations.delete(opId);
			if (this.locks.get(ref.projectId)?.id === opId) this.locks.delete(ref.projectId);
			this.pump();
			throw err;
		}

		const timeoutMs = this.config.timeouts.compositionsMs;
		const deadline = Date.now() + timeoutMs;
		const abort = new AbortController();
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			abort.abort();
		}, timeoutMs);
		const lines: string[] = [];
		const {ctx} = this.makeContext(opId, abort.signal, ref, {
			log: (line) => {
				lines.push(line);
				if (lines.length > 500) lines.shift();
			},
			tail: () => lines.slice(-40).map((l) => ctx.redact(l)),
			trackProcess: (r) => {
				op.process = r;
				this.persistOperations();
			},
		});
		const tmp = opTmpDir(this.config, ref.projectId, opId);
		try {
			await fsp.mkdir(tmp, {recursive: true});
			ctx.addRedactionRules([{from: tmp, to: '<op-tmp>'}]);
			const snapshot = await takeSnapshot({
				projectAbs: ref.absPath,
				destDir: path.join(tmp, 'snapshot'),
				limits: this.config.snapshot,
				signal: abort.signal,
			});
			assertEntryInSnapshot(snapshot, entry);
			const toolchain = await probeToolchain(this.config);
			requireToolchain(toolchain);
			const ready = requireReadyWorkspace({config: this.config, projectId: ref.projectId, snapshot, toolchain});
			ctx.addRedactionRules([{from: ready.workspace, to: ''}]);
			verifyRemotionPackages(ready.workspace, snapshot.packageJson);
			const browserExecutable = this.browser.requireExecutable();
			await syncSource(snapshot.dir, ready.workspace);
			const bundleDir = path.join(tmp, 'bundle');
			await bundle({
				ws: ready.workspace,
				entry,
				outDir: bundleDir,
				toolchain,
				config: this.config,
				ctx,
				timeoutMs: Math.max(1000, deadline - Date.now()),
			});
			const compositions = await listCompositions({
				ws: ready.workspace,
				serveUrl: bundleDir,
				inputProps,
				gl,
				browserExecutable,
				toolchain,
				ctx,
				timeoutMs: Math.max(1000, deadline - Date.now()),
			});
			return {project: ref.project, projectVersion: snapshot.digest, compositions};
		} catch (err) {
			if (timedOut) {
				throw new ToolError('OPERATION_TIMEOUT', `list_compositions did not finish within ${Math.round(timeoutMs / 1000)} s`, {
					timeoutMs,
					log: ctx.tail(),
				});
			}
			const payload = toErrorPayload(err);
			throw new ToolError(payload.code, ctx.redact(payload.message), JSON.parse(ctx.redact(JSON.stringify(payload.details))) as Record<string, unknown>);
		} finally {
			clearTimeout(timer);
			try {
				await removeTreeQuiet(tmp);
				this.operations.delete(opId);
				this.persistOperations();
			} finally {
				// A failed state write must not leave the project locked for every later job and cleanup.
				this.touchProject(ref);
				this.cacheCapacityPending = true;
				if (this.locks.get(ref.projectId)?.id === opId) this.locks.delete(ref.projectId);
				this.pump();
			}
		}
	}

	async cleanupProject(args: {project: unknown}): Promise<{project: string; projectId: string} & CleanupResult> {
		const ref = this.parseProject(args.project);
		const rec = this.registry.get(ref.projectId);
		if (!rec) {
			throw new ToolError('PROJECT_NOT_FOUND', 'This project was never used with this service; nothing is deleted', {project: ref.project});
		}
		const result = (await this.cleanCache(ref.projectId, 'manual', {ifBusy: 'throw'}))!;
		return {project: ref.project, projectId: ref.projectId, ...result};
	}
}
