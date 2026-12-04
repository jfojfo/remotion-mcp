import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {JobLog} from '../../src/logs.js';
import {remotionCliScript} from '../../src/workspace.js';
import {JobTiming} from '../../src/timing.js';
import {applyOverlay, call, connect, preparedProject, readJobRecord, readFullLog, startServer, testBrowserConfig, waitForJob, writeServiceConfig} from '../helpers/harness.js';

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

	const runStill = async (compositionId: string, output: string, timeoutInMilliseconds?: number) => {
		const sub = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId, output, timeoutInMilliseconds});
		expect(sub.isError, sub.text).toBe(false);
		return (await waitForJob(ctx.client, sub.data.jobId)).job;
	};

	it('F14: status defaults to a small summary, details retain logs, large cursors are harmless', async () => {
		const id = ctx.prepareJob.jobId;
		const summary = await call(ctx.client, 'get_render_job', {jobId: id});
		expect(summary.data.view).toBe('summary');
		expect(summary.data.log.text).toBe('');
		expect(Buffer.byteLength(summary.text)).toBeLessThan(8192);
		const details = await call(ctx.client, 'get_render_job', {jobId: id, view: 'details'});
		expect(details.data.log.text.length).toBeGreaterThan(0);
		for (const logCursor of [1e12, Number.MAX_SAFE_INTEGER]) {
			const res = await call(ctx.client, 'get_render_job', {jobId: id, logCursor});
			expect(res.isError, res.text).toBe(false);
			expect(res.data.log).toMatchObject({text: '', hasMore: false, cursorAdjusted: true});
		}
		const conflict = await call(ctx.client, 'get_render_job', {jobId: id, view: 'summary', logCursor: 0});
		expect(conflict.data.error.code).toBe('INVALID_ARGUMENT');
		for (const logCursor of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
			const res = await call(ctx.client, 'get_render_job', {jobId: id, logCursor});
			expect(res.isError).toBe(true);
		}
		const before = performance.now();
		const terminal = await call(ctx.client, 'get_render_job', {jobId: id, waitMs: 20_000});
		expect(terminal.data.status).toBe('succeeded');
		expect(performance.now() - before).toBeLessThan(2000);
	});

	it('F14: bounded waiting observes a revision change and reports stable final timing', async () => {
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/wait.mp4'});
		const first = (await call(ctx.client, 'get_render_job', {jobId: sub.data.jobId})).data;
		const next = (await call(ctx.client, 'get_render_job', {jobId: sub.data.jobId, sinceRevision: first.revision, waitMs: 20_000})).data;
		expect(next.revision).toBeGreaterThan(first.revision);
		const phase = (await call(ctx.client, 'get_render_job', {jobId: sub.data.jobId, waitFor: 'phase', waitMs: 20_000})).data;
		expect(phase.phase !== next.phase || phase.status !== next.status).toBe(true);
		let job;
		do {
			const before = performance.now();
			job = (await call(ctx.client, 'get_render_job', {jobId: sub.data.jobId, waitFor: 'terminal', waitMs: 20_000, sinceRevision: 0})).data;
			if (!job.finishedAt) expect(performance.now() - before).toBeGreaterThanOrEqual(19_900);
		} while (!job.finishedAt);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.timing.elapsedMs).toBeGreaterThan(0);
		expect(job.timing.phaseDurationsMs.verify).toBeGreaterThan(0);
		expect(job.timing.frameEtaSeconds).toBeNull();
		expect((await call(ctx.client, 'get_render_job', {jobId: job.jobId})).data.timing).toEqual(job.timing);
	});

	it.skipIf(os.availableParallelism() < 2)('F14: a frame switch timeout retries once with fewer tabs and keeps actionable diagnostics', async () => {
		const prepared = readJobRecord(ctx.sandbox, ctx.prepareJob.jobId);
		const ws = path.join(ctx.sandbox.serviceDir, '.remotion-mcp/cache/projects', prepared.projectId, 'workspaces', prepared.result.environmentKey);
		const cli = remotionCliScript(ws);
		const original = fs.readFileSync(cli, 'utf8');
		const output = 'out/timeout-retry.mp4';
		try {
			// Replay the CLI failure at the subprocess boundary. The successful retry runs
			// the project's real renderer and must produce a decodable artifact.
			for (const persistent of [true, false]) {
				const inject = `
if (process.argv[2] === 'render') {
	const fs = require('node:fs');
	const output = process.argv[5];
	if (fs.existsSync(output)) throw Error('Partial output survived retry');
	if (!process.argv.includes('--timeout=60000')) throw Error('Missing delayRender override');
	if (${persistent} || !process.argv.includes('--concurrency=1')) {
		fs.writeFileSync(output, 'partial');
		console.log('Concurrency          ' + (process.argv.includes('--concurrency=1') ? '1x' : '2x'));
		console.log('[Tab 1] render warning');
		for (let i = 0; i < 100; i++) console.log('Rendered 27/60');
		console.log('An error occurred while rendering frame 28:');
		console.log(' Error  A delayRender() "Setting the current frame to 28" was called but not cleared after 58000ms.');
		console.log('1266 │ const called = Error()');
		process.exitCode = 1;
		return;
	}
}
`;
				fs.writeFileSync(cli, original.replace(/^(#![^\n]*\n)?/, (header) => header + inject));
				const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic',
					concurrency: 2, timeoutInMilliseconds: 60000, output});
				expect(sub.isError, sub.text).toBe(false);
				const {job} = await waitForJob(ctx.client, sub.data.jobId);
				const log = await readFullLog(ctx.client, job.jobId);
				expect(log.match(/Restarting the render once/g)).toHaveLength(1);
				expect(job.warnings).toContainEqual(expect.stringContaining('frame 28'));
				if (persistent) {
					expect(job.error).toMatchObject({code: 'FRAME_TIMEOUT', details: {frame: 28, framesRendered: 27, totalFrames: 60, attempt: 2, concurrency: 1, browserConsole: ['[Tab 1] render warning']}});
					expect(job.error.details.log.join('\n')).not.toContain('1266 │');
					expect(log.match(/Rendered 27\/60/g)).toHaveLength(2);
					expect(job.artifact).toBeNull();
				} else {
					expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
					expect(job.artifact.media.frames).toBe(60);
				}
			}
		} finally { fs.writeFileSync(cli, original); }
	});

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
			const job = await runStill('Hang', 'out/f14-hang.png', 7000);
			expect(job.status).toBe('failed');
			expect(job.error.code).toBe('OPERATION_TIMEOUT');
			expect(job.error.details.timeoutScope).toBe('renderer');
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

describe('F14 bounded Unicode logs and phase-local ETA', () => {
	it('F14: byte pagination preserves Unicode and exposes the minimum budget for a multibyte character', () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f14-unicode-'));
		try {
			const log = new JobLog(dir, 'unicode', 4096, () => ({apply: (s: string) => s}) as any);
			log.append('中文🙂 line');
			const full = log.read(0, 4096).text;
			let cursor = 0;
			let text = '';
			for (let i = 0; i < 200; i++) {
				let chunk = log.read(cursor, 1);
				if (chunk.minBytesRequired) chunk = log.read(cursor, chunk.minBytesRequired);
				expect(chunk.text).not.toContain('\uFFFD');
				text += chunk.text;
				cursor = chunk.nextCursor;
				if (!chunk.hasMore) break;
			}
			expect(text).toBe(full);
			expect(() => log.read(Infinity, 512)).toThrow();
			expect(() => log.read(0, -1)).toThrow();
		} finally { fs.rmSync(dir, {recursive: true, force: true}); }
	});

	it('F14: ETA uses frame samples, resets for encoding, and becomes unknown when stalled', () => {
		let clock = 0;
		const timing = new JobTiming(() => clock);
		timing.update('render', {step: 'frames', current: 0, total: 100});
		expect(timing.snapshot().frameEtaSeconds).toBeNull();
		clock += 1000;
		timing.update('render', {step: 'frames', current: 10, total: 100});
		expect(timing.snapshot()).toMatchObject({renderFps: 10, frameEtaSeconds: 9});
		clock += 16000;
		expect(timing.snapshot().renderFps).toBeNull();
		timing.update('render', {step: 'encode', current: 2, total: 100});
		expect(timing.snapshot().frameEtaSeconds).toBeNull();
	});
});
