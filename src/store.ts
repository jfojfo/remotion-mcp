import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {Phase, PhaseProgress} from './context.js';
import {ToolError, type ErrorPayload} from './errors.js';
import {readJsonFile, writeJsonAtomic} from './fs-utils.js';
import type {ProcessRecord} from './process.js';
import type {MediaMetadata} from './verify.js';
import type {RenderOptions, ContactOptions} from './render-options.js';
import type {TimingSnapshot} from './timing.js';

export type JobType = 'prepare' | 'still' | 'render' | 'contact';
export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
export const isTerminal = (s: JobStatus) => TERMINAL_STATUSES.has(s);

export type Artifact = {
	kind?: 'download' | 'shared';
	artifactId?: string;
	downloadPath?: string;
	filename?: string;
	mimeType?: string;
	expiresAt?: string;
	/** HTTP download path, or a Home-relative file path for legacy shared delivery. */
	path: string;
	output: string;
	bytes: number;
	sha256: string;
	media: MediaMetadata;
	publishedAt: string;
};

export type PublishRecord = {
	kind?: 'download' | 'shared';
	artifact?: Artifact;
	overwrite?: boolean;
	output: string;
	partial: string;
	sha256: string;
	bytes: number;
	media: MediaMetadata;
	startedAt: string;
};

export type JobParams = RenderOptions & Partial<ContactOptions> & {
	delivery?: 'download' | 'shared';
	entry: string;
	compositionId?: string;
	frame?: number;
	inputProps?: Record<string, unknown>;
	output?: string;
};

export type JobRecord = {
	revision?: number;
	timing?: TimingSnapshot;
	jobId: string;
	seq: number;
	type: JobType;
	project: string;
	projectId: string;
	params: JobParams;
	status: JobStatus;
	phase: Phase | null;
	progress: (PhaseProgress & {phase: Phase}) | null;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
	updatedAt: string;
	cancelRequested: boolean;
	error: ErrorPayload | null;
	result: Record<string, unknown> | null;
	artifact: Artifact | null;
	/** Managed process currently running for this job (for restart recovery). */
	process: ProcessRecord | null;
	/** Set while a deliverable is being committed to artifact storage or shared out/. */
	publishing: PublishRecord | null;
	warnings: string[];
};

export const newJobId = () => `job_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;

/** One JSON file per job, written atomically. Terminal states are never left again. */
export class JobStore {
	private jobs = new Map<string, JobRecord>();
	private seq = 0;

	constructor(private readonly dir: string) {}

	load() {
		for (const name of fs.readdirSync(this.dir)) {
			if (!name.endsWith('.json')) continue;
			const rec = readJsonFile<JobRecord>(path.join(this.dir, name));
			if (rec && typeof rec.jobId === 'string') {
				this.jobs.set(rec.jobId, rec);
				this.seq = Math.max(this.seq, rec.seq ?? 0);
			}
		}
	}

	all(): JobRecord[] {
		return [...this.jobs.values()].sort((a, b) => a.seq - b.seq);
	}

	get(jobId: string): JobRecord | undefined {
		return this.jobs.get(jobId);
	}

	private file(jobId: string) {
		return path.join(this.dir, `${jobId}.json`);
	}

	create(init: Omit<JobRecord, 'seq' | 'createdAt' | 'updatedAt'>): JobRecord {
		const now = new Date().toISOString();
		const rec: JobRecord = {...init, seq: this.seq + 1, createdAt: now, updatedAt: now};
		try {
			writeJsonAtomic(this.file(rec.jobId), rec);
		} catch (err) {
			throw new ToolError('STORAGE_FAILED', 'Could not persist the job record; nothing was started', {
				reason: (err as NodeJS.ErrnoException).code ?? (err as Error).message,
			});
		}
		this.seq = rec.seq;
		this.jobs.set(rec.jobId, rec);
		return rec;
	}

	/** Applies a patch; `persist: false` keeps high-frequency progress in memory only. */
	update(jobId: string, patch: Partial<JobRecord>, {persist = true}: {persist?: boolean} = {}): JobRecord {
		const current = this.jobs.get(jobId);
		if (!current) throw new ToolError('JOB_NOT_FOUND', 'Unknown job', {jobId});
		if (isTerminal(current.status) && patch.status && patch.status !== current.status) {
			throw new Error(`Job ${jobId} is already ${current.status}; refusing to move to ${patch.status}`);
		}
		const next: JobRecord = {...current, ...patch, revision: (current.revision ?? 0) + 1, updatedAt: new Date().toISOString()};
		this.jobs.set(jobId, next);
		if (persist) writeJsonAtomic(this.file(jobId), next);
		return next;
	}
}

export type ProjectRecord = {
	projectId: string;
	project: string;
	registeredAt: string;
	updatedAt: string;
	lastPrepared: {environmentKey: string; projectVersion: string; jobId: string; at: string} | null;
	lastCleanup: {status: string; at: string; failures: {path: string; error: string}[]; reason?: 'manual' | 'expired' | 'capacity' | 'upload_removed'} | null;
	/** Last prepare/render/query/job end for this project; drives automatic cache expiry. */
	lastUsedAt?: string;
};

/** Projects the service has accepted work for; cleanup refuses unknown projects. */
export class ProjectRegistry {
	constructor(private readonly dir: string) {}

	private file(projectId: string) {
		return path.join(this.dir, `${projectId}.json`);
	}

	get(projectId: string): ProjectRecord | null {
		return readJsonFile<ProjectRecord>(this.file(projectId));
	}

	register(projectId: string, project: string): ProjectRecord {
		const existing = this.get(projectId);
		if (existing) return existing;
		const now = new Date().toISOString();
		const rec: ProjectRecord = {projectId, project, registeredAt: now, updatedAt: now, lastPrepared: null, lastCleanup: null};
		try {
			writeJsonAtomic(this.file(projectId), rec);
		} catch (err) {
			throw new ToolError('STORAGE_FAILED', 'Could not persist the project record', {
				reason: (err as NodeJS.ErrnoException).code ?? (err as Error).message,
			});
		}
		return rec;
	}

	update(projectId: string, patch: Partial<ProjectRecord>) {
		const existing = this.get(projectId);
		if (!existing) return;
		writeJsonAtomic(this.file(projectId), {...existing, ...patch, updatedAt: new Date().toISOString()});
	}
}
