import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {applyOverlay, call, connect, preparedProject, readFullLog, startServer, testBrowserConfig, waitForJob, writeServiceConfig} from '../helpers/harness.js';

const PHASE_ORDER = ['snapshot', 'install', 'bundle', 'render', 'verify', 'publish'];

describe('F14 job status, errors and logs', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let dir: string;
	let pristine: Map<string, Buffer>;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f14'});
		dir = ctx.sandbox.projectAbs('demo');
		pristine = new Map(fs.readdirSync(path.join(dir, 'src')).map((n) => [n, fs.readFileSync(path.join(dir, 'src', n))]));
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	const restore = () => {
		for (const n of fs.readdirSync(path.join(dir, 'src'))) {
			if (!pristine.has(n)) fs.rmSync(path.join(dir, 'src', n));
		}
		for (const [n, buf] of pristine) fs.writeFileSync(path.join(dir, 'src', n), buf);
	};

	const runStill = async (compositionId: string, output: string) => {
		const sub = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId, output});
		expect(sub.isError, sub.text).toBe(false);
		return (await waitForJob(ctx.client, sub.data.jobId)).job;
	};

	it('F14: a render reports ordered phases and progress, then a stable terminal state', async () => {
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f14.mp4'});
		const {job, seen} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		const phases = seen.map((s) => s.phase).filter((p): p is string => Boolean(p));
		const indexes = phases.map((p) => PHASE_ORDER.indexOf(p));
		expect(indexes.every((i) => i >= 0)).toBe(true);
		expect([...indexes].sort((a, b) => a - b)).toEqual(indexes);
		expect(phases).toContain('render');
		const ratios = seen.filter((s) => s.phase === 'render' && typeof s.ratio === 'number').map((s) => s.ratio!);
		expect(ratios.every((r) => r >= 0 && r <= 1)).toBe(true);
		const log = await readFullLog(ctx.client, job.jobId);
		const logged = [...log.matchAll(/--- phase: (\w+)/g)].map((m) => m[1]);
		expect(logged).toEqual(['snapshot', 'bundle', 'render', 'verify', 'publish']);
		expect(log).toMatch(/Rendered \d+\/60/);

		await new Promise((r) => setTimeout(r, 1500));
		const again = await call(ctx.client, 'get_render_job', {jobId: job.jobId, maxLogBytes: 1});
		const {log: _a, ...first} = job;
		const {log: _b, ...second} = again.data;
		expect(second).toEqual(first);
		expect(second.phase).toBeNull();
	});

	it('F14: unknown job → JOB_NOT_FOUND', async () => {
		const res = await call(ctx.client, 'get_render_job', {jobId: 'job_doesnotexist'});
		expect(res.isError).toBe(true);
		expect(res.data.error.code).toBe('JOB_NOT_FOUND');
	});

	it('F14: syntax error → failed with BUNDLE_FAILED, project-relative diagnostics', async () => {
		applyOverlay('syntax', dir);
		try {
			const job = await runStill('Basic', 'out/f14-syntax.png');
			expect(job.status).toBe('failed');
			expect(job.error.code).toBe('BUNDLE_FAILED');
			expect(job.error.details.phase).toBe('bundle');
			expect(job.error.details.diagnostics.join('\n')).toMatch(/src\/Broken\.tsx:\d+:\d+/);
			const log = await readFullLog(ctx.client, job.jobId);
			expect(log).toMatch(/src\/Broken\.tsx/);
			expect(log).not.toContain(ctx.sandbox.root);
			expect(JSON.stringify(job)).not.toContain(ctx.sandbox.root);
		} finally {
			restore();
		}
	});

	it('F14: missing asset → ASSET_LOAD_FAILED', async () => {
		applyOverlay('missing-asset', dir);
		try {
			const job = await runStill('MissingAsset', 'out/f14-asset.png');
			expect(job.status).toBe('failed');
			expect(job.error.code).toBe('ASSET_LOAD_FAILED');
			expect(JSON.stringify(job.error)).toMatch(/does-not-exist\.png/);
			expect(JSON.stringify(job.error)).not.toContain(ctx.sandbox.root);
		} finally {
			restore();
		}
	});

	it('F14: a render that never finishes loading → OPERATION_TIMEOUT', async () => {
		applyOverlay('timeout-render', dir);
		try {
			const job = await runStill('Hang', 'out/f14-hang.png');
			expect(job.status).toBe('failed');
			expect(job.error.code).toBe('OPERATION_TIMEOUT');
			expect(job.artifact).toBeNull();
		} finally {
			restore();
		}
	});

	it('F14: log cursor pages through the log without gaps or overlap', async () => {
		const sub = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f14-cursor.png'});
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		const full = await readFullLog(ctx.client, job.jobId);
		let cursor = 0;
		let paged = '';
		for (let i = 0; i < 10_000; i++) {
			const res = await call(ctx.client, 'get_render_job', {jobId: job.jobId, logCursor: cursor, maxLogBytes: 512});
			expect(Buffer.byteLength(res.data.log.text)).toBeLessThanOrEqual(512);
			expect(res.data.log.cursor).toBe(cursor);
			paged += res.data.log.text;
			if (!res.data.log.hasMore) break;
			expect(res.data.log.nextCursor).toBeGreaterThan(cursor);
			cursor = res.data.log.nextCursor;
		}
		expect(paged).toBe(full);
		expect(full.length).toBeGreaterThan(512);
	});

	it('F14: per-job logs are capped; old content is reported as truncated', async () => {
		await ctx.server.stop();
		writeServiceConfig(ctx.sandbox, {...testBrowserConfig(), logs: {maxBytesPerJob: 4096, maxJobLogs: 200}});
		const server = await startServer(ctx.sandbox);
		const client = await connect(server.url);
		try {
			const sub = await call(client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f14-capped.mp4'});
			const {job} = await waitForJob(client, sub.data.jobId);
			expect(job.status).toBe('succeeded');
			const logFile = path.join(ctx.sandbox.serviceDir, '.remotion-mcp', 'data', 'logs', `${job.jobId}.log`);
			expect(fs.statSync(logFile).size).toBeLessThanOrEqual(4096);
			const res = await call(client, 'get_render_job', {jobId: job.jobId, logCursor: 0, maxLogBytes: 64 * 1024});
			expect(res.data.log.truncatedBefore).toBe(true);
			expect(res.data.log.cursor).toBeGreaterThan(0);
			expect(res.data.log.text).toMatch(/Job finished: succeeded/);
		} finally {
			await client.close();
			await server.stop();
		}
	});
});
