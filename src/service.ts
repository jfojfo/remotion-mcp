import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {BrowserManager} from './browser.js';
import {cleanProjectCache, type CleanupResult} from './cleanup.js';
import {RUNTIME_DIR_NAME, type ResolvedConfig} from './config.js';
import type {OpContext, Phase, PhaseProgress} from './context.js';
import {ToolError, toErrorPayload, type ErrorPayload} from './errors.js';
import {readJsonFile, removeTreeQuiet, sha256File, writeJsonAtomic} from './fs-utils.js';
import {JobLog, pruneLogs} from './logs.js';
import {
	assertProjectOnDisk,
	formatProjectPath,
	parseOutputPath,
	parseProjectPath,
	parseRelativePath,
	type ProjectRef,
} from './paths.js';
import {processGroupMembers, processStartTime, terminateGroup, type ProcessRecord} from './process.js';
import {outputExists, publishArtifact} from './publish.js';
import {Redactor, type PathRule} from './redact.js';
import {bundle, listCompositions, renderStill, renderVideo, writePropsFile, type CompositionInfo} from './remotion.js';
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
import {execQuick} from './process.js';
import {probeToolchain, requireToolchain, which, type Toolchain} from './toolchain.js';
import {verifyMp4, verifyPng} from './verify.js';
import {
	opTmpDir,
	prepareWorkspace,
	requireReadyWorkspace,
	syncSource,
	verifyRemotionPackages,
} from './workspace.js';
import {SERVER_NAME, SERVER_VERSION} from './version.js';

type LockHolder = {kind: 'job' | 'operation' | 'recovery'; id: string; operation?: string};

type RunState = {
	abort: AbortController;
	committing: boolean;
	committed: boolean;
	done: Promise<void>;
	reason: 'cancel' | 'shutdown' | null;
};

type OperationRecord = {opId: string; projectId: string; operation: string; process: ProcessRecord | null};

const MAX_INPUT_PROPS_BYTES = 1024 * 1024;
const CANCEL_WAIT_MS = 10_000;
const PROGRESS_PERSIST_MS = 1000;

const now = () => new Date().toISOString();

export type ServerInfo = Record<string, unknown>;

export class Service {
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
	private recoveryIssues: {jobId: string | null; projectId: string; project: string | null; message: string; pgid: number}[] = [];
	private recoveryTimer: NodeJS.Timeout | null = null;
	private shuttingDown = false;
	readonly startedAt = now();

	constructor(readonly config: ResolvedConfig) {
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
		await this.recover();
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
		if (this.recoveryTimer) clearInterval(this.recoveryTimer);
		for (const jobId of this.queue.splice(0)) {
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
		await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, 15_000))]);
		fs.rmSync(this.lockFile, {force: true});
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
		}

		const ops = readJsonFile<OperationRecord[]>(this.operationsFile) ?? [];
		for (const op of ops) {
			if (op.process && !(await this.reapProcess(op.process))) {
				this.locks.set(op.projectId, {kind: 'recovery', id: op.opId});
				this.recoveryIssues.push({
					jobId: null,
					projectId: op.projectId,
					project: projectOf(op.projectId),
					message: `A process of the interrupted ${op.operation} could not be confirmed stopped`,
					pgid: op.process.pgid,
				});
				continue;
			}
			await removeTreeQuiet(opTmpDir(this.config, op.projectId, op.opId));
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
		let ref: ProjectRef;
		try {
			ref = this.parseProject(job.project);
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

	private parseProject(project: unknown): ProjectRef {
		return parseProjectPath(project, {allowedRoots: this.config.allowedRoots, homeDir: this.config.homeDir});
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

	async serverInfo(): Promise<ServerInfo> {
		const tc = await probeToolchain(this.config);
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
					description: 'Each project renders with node_modules/@remotion/cli from its own Mac workspace, installed by prepare_project from package-lock.json',
				},
				globalRemotionCli: globalCli,
			},
			browser: this.browser.status(),
			storage: {
				workingDirectory: '<service-dir>',
				cache: {location: `${RUNTIME_DIR_NAME}/cache/`, ...writable(storage.cacheDir)},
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

	async submit(type: JobType, args: {
		project: unknown;
		entry: unknown;
		compositionId?: unknown;
		frame?: unknown;
		inputProps?: unknown;
		output?: unknown;
	}) {
		const ref = this.parseProject(args.project);
		const entry = parseRelativePath(args.entry, 'entry');
		await assertProjectOnDisk(ref, this.config.homeDir);
		await this.assertEntryOnDisk(ref, entry);
		const params: JobParams = {entry};
		let outputRel: string | null = null;
		if (type !== 'prepare') {
			if (typeof args.compositionId !== 'string' || args.compositionId.trim() === '') {
				throw new ToolError('INVALID_ARGUMENT', 'compositionId is required', {field: 'compositionId'});
			}
			params.compositionId = args.compositionId;
			params.inputProps = this.validateInputProps(args.inputProps);
			outputRel = parseOutputPath(args.output, type === 'still' ? '.png' : '.mp4');
			params.output = outputRel;
			if (type === 'still') {
				const frame = args.frame ?? 0;
				if (typeof frame !== 'number' || !Number.isInteger(frame) || frame < 0) {
					throw new ToolError('INVALID_ARGUMENT', 'frame must be a non-negative integer', {field: 'frame'});
				}
				params.frame = frame;
			}
			await this.assertOutputParentsSafe(ref, outputRel);
			if (await outputExists(ref.absPath, outputRel)) {
				throw new ToolError('OUTPUT_EXISTS', 'The output file already exists; outputs are never overwritten', {output: outputRel});
			}
			const holder = this.outputs.get(this.outputKey(ref.projectId, outputRel));
			if (holder) {
				throw new ToolError('OUTPUT_EXISTS', 'Another active job already targets this output', {output: outputRel, jobId: holder});
			}
		}
		this.registry.register(ref.projectId, ref.project);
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
		if (outputRel) this.outputs.set(this.outputKey(ref.projectId, outputRel), job.jobId);
		this.jobLog(job.jobId).append(`Job ${job.jobId} (${type}) accepted for ${ref.project}`);
		this.queue.push(job.jobId);
		setImmediate(() => this.pump());
		return {jobId: job.jobId, status: job.status, type, project: ref.project, createdAt: job.createdAt};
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
		this.store.update(jobId, {...patch, status, finishedAt: now(), process: null});
		if (job.params.output) {
			const key = this.outputKey(job.projectId, job.params.output);
			if (this.outputs.get(key) === jobId) this.outputs.delete(key);
		}
		this.jobLog(jobId).append(`Job finished: ${status}${patch.error ? ` (${patch.error.code})` : ''}`);
	}

	private startJob(job: JobRecord) {
		const abort = new AbortController();
		let resolveDone!: () => void;
		const state: RunState = {abort, committing: false, committed: false, done: new Promise((r) => (resolveDone = r)), reason: null};
		this.running.set(job.jobId, state);
		this.store.update(job.jobId, {status: 'running', startedAt: now(), phase: 'snapshot', progress: {phase: 'snapshot', ratio: 0}});
		let log = this.jobLog(job.jobId);
		const ref = this.parseProject(job.project);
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
				this.store.update(job.jobId, {phase, progress: {phase, ...p}}, {persist});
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
			await fsp.mkdir(tmp, {recursive: true});
			ctx.addRedactionRules([{from: tmp, to: '<job-tmp>'}]);
			if (job.type === 'prepare') {
				const result = await this.runPrepare(job, ref, tmp, ctx);
				return {result, artifact: null};
			}
			const artifact = await this.runRender(job, ref, tmp, ctx, state);
			return {result: null, artifact};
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
				},
			)
			.finally(async () => {
				await removeTreeQuiet(tmp);
				this.running.delete(job.jobId);
				this.lastPersist.delete(job.jobId);
				if (this.locks.get(job.projectId)?.id === job.jobId) this.locks.delete(job.projectId);
				resolveDone();
				pruneLogs(this.config.storage.logsDir, this.config.logs.maxJobLogs, new Set([...this.running.keys(), ...this.queue]));
				this.pump();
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
		const outFile = path.join(renderDir, job.type === 'still' ? 'still.png' : 'video.mp4');
		const common = {
			ws: ready.workspace,
			serveUrl: bundleDir,
			compositionId: params.compositionId!,
			outFile,
			propsFile,
			browserExecutable,
			toolchain,
			config: this.config,
			ctx,
		};
		if (job.type === 'still') {
			await renderStill({...common, frame: params.frame ?? 0});
		} else {
			await renderVideo(common);
		}
		if (!fs.existsSync(outFile)) {
			throw new ToolError('RENDER_FAILED', 'Renderer exited successfully but produced no file', {log: ctx.tail()});
		}

		ctx.progress('verify', {ratio: 0});
		const media =
			job.type === 'still'
				? await verifyPng(outFile)
				: await verifyMp4({file: outFile, ws: ready.workspace, toolchain, config: this.config, ctx});
		ctx.log(`Verified ${job.type === 'still' ? 'PNG' : 'MP4'}: ${JSON.stringify(media)}`);
		ctx.progress('verify', {ratio: 1});
		if (ctx.signal.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');

		const artifact = await publishArtifact({
			jobId: job.jobId,
			projectAbs: ref.absPath,
			project: ref.project,
			outputRel: params.output!,
			sourceFile: outFile,
			media,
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

	getJob(jobId: unknown, logCursor?: number, maxLogBytes?: number) {
		if (typeof jobId !== 'string') throw new ToolError('INVALID_ARGUMENT', 'jobId is required');
		const job = this.store.get(jobId);
		if (!job) throw new ToolError('JOB_NOT_FOUND', 'No job with this ID', {jobId});
		const log = this.jobLog(jobId).read(logCursor ?? 0, Math.min(maxLogBytes ?? 64 * 1024, 256 * 1024));
		const queuePosition = job.status === 'queued' ? this.queue.indexOf(jobId) + 1 || null : null;
		const {inputProps: _inputProps, ...params} = job.params;
		return {
			jobId: job.jobId,
			type: job.type,
			project: job.project,
			status: job.status,
			phase: job.phase,
			progress: job.progress,
			queuePosition,
			params,
			createdAt: job.createdAt,
			startedAt: job.startedAt,
			finishedAt: job.finishedAt,
			cancelRequested: job.cancelRequested,
			result: job.result,
			artifact: job.artifact,
			error: job.error,
			warnings: job.warnings,
			log,
		};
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
			return {jobId, accepted: false, status: job.status, reason: 'the artifact is already being committed to the shared directory'};
		}
		this.store.update(jobId, {cancelRequested: true});
		this.jobLog(jobId).append('Cancellation requested');
		state.reason = 'cancel';
		state.abort.abort();
		await Promise.race([state.done, new Promise((r) => setTimeout(r, CANCEL_WAIT_MS))]);
		return {jobId, accepted: true, status: this.store.get(jobId)!.status};
	}

	/** Short synchronous operation holding the project lock (list_compositions). */
	async listCompositions(args: {project: unknown; entry: unknown; inputProps?: unknown}): Promise<{project: string; projectVersion: string; compositions: CompositionInfo[]}> {
		const ref = this.parseProject(args.project);
		const entry = parseRelativePath(args.entry, 'entry');
		const inputProps = this.validateInputProps(args.inputProps);
		await assertProjectOnDisk(ref, this.config.homeDir);
		await this.assertEntryOnDisk(ref, entry);
		this.registry.register(ref.projectId, ref.project);
		if (this.isProjectBusy(ref.projectId)) {
			throw new ToolError('PROJECT_BUSY', 'The project has queued or running operations', this.busyDetails(ref.projectId));
		}
		const opId = `op_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
		this.locks.set(ref.projectId, {kind: 'operation', id: opId, operation: 'list_compositions'});
		const op: OperationRecord = {opId, projectId: ref.projectId, operation: 'list_compositions', process: null};
		this.operations.set(opId, op);
		this.persistOperations();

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
			await removeTreeQuiet(tmp);
			this.operations.delete(opId);
			this.persistOperations();
			if (this.locks.get(ref.projectId)?.id === opId) this.locks.delete(ref.projectId);
			this.pump();
		}
	}

	async cleanupProject(args: {project: unknown}): Promise<{project: string; projectId: string} & CleanupResult> {
		const ref = this.parseProject(args.project);
		const rec = this.registry.get(ref.projectId);
		if (!rec) {
			throw new ToolError('PROJECT_NOT_FOUND', 'This project was never used with this service; nothing is deleted', {project: ref.project});
		}
		if (this.isProjectBusy(ref.projectId)) {
			throw new ToolError('PROJECT_BUSY', 'The project has queued or running operations; nothing was deleted', this.busyDetails(ref.projectId));
		}
		const opId = `op_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
		this.locks.set(ref.projectId, {kind: 'operation', id: opId, operation: 'cleanup_project'});
		try {
			const result = await cleanProjectCache({
				projectsCacheDir: this.config.storage.projectsCacheDir,
				projectId: ref.projectId,
				displayPrefix: `${RUNTIME_DIR_NAME}/cache/projects/${ref.projectId}`,
			});
			this.registry.update(ref.projectId, {
				lastPrepared: result.status === 'nothing_to_clean' ? rec.lastPrepared : null,
				lastCleanup: {status: result.status, at: now(), failures: result.failures},
			});
			return {project: ref.project, projectId: ref.projectId, ...result};
		} finally {
			if (this.locks.get(ref.projectId)?.id === opId) this.locks.delete(ref.projectId);
			this.pump();
		}
	}
}
