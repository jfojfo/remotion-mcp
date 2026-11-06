import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, groupMembers, preparedProject, readJobRecord, waitForJob} from '../helpers/harness.js';

describe('F15 cancellation', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let outDir: string;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f15'});
		outDir = path.join(ctx.sandbox.projectAbs('demo'), 'out');
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	const submit = async (output: string) => {
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output});
		expect(sub.isError, sub.text).toBe(false);
		return sub.data.jobId as string;
	};
	const outFiles = (needle: string) => (fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((n) => n.includes(needle)) : []);

	it('F15: a queued job is cancelled without ever starting', async () => {
		const running = await submit('out/f15-first.mp4');
		const queued = await submit('out/f15-queued.mp4');
		const res = await call(ctx.client, 'cancel_render_job', {jobId: queued});
		expect(res.data).toMatchObject({accepted: true, status: 'cancelled'});
		const job = (await call(ctx.client, 'get_render_job', {jobId: queued})).data;
		expect(job.status).toBe('cancelled');
		expect(job.startedAt).toBeNull();
		expect(job.error.code).toBe('JOB_CANCELLED');
		await waitForJob(ctx.client, running);
		expect(outFiles('f15-queued')).toEqual([]);
	});

	it('F15: a running render stops within 10 s, its process group is gone, nothing is delivered', async () => {
		const jobId = await submit('out/f15-running.mp4');
		await waitForJob(ctx.client, jobId, {until: (j) => j.phase === 'render' && (j.progress?.current ?? 0) > 0});
		const rec = readJobRecord(ctx.sandbox, jobId);
		expect(rec.process?.pgid).toBeGreaterThan(1);
		expect(groupMembers(rec.process.pgid).length).toBeGreaterThan(0);
		const t0 = Date.now();
		const res = await call(ctx.client, 'cancel_render_job', {jobId});
		expect(Date.now() - t0).toBeLessThan(10_000);
		expect(res.data).toMatchObject({accepted: true, status: 'cancelled'});
		expect(groupMembers(rec.process.pgid)).toEqual([]);
		const job = (await call(ctx.client, 'get_render_job', {jobId})).data;
		expect(job.status).toBe('cancelled');
		expect(job.cancelRequested).toBe(true);
		expect(job.artifact).toBeNull();
		expect(outFiles('f15-running')).toEqual([]);
		const tmp = path.join(ctx.sandbox.serviceDir, '.remotion-mcp', 'cache', 'projects', rec.projectId, 'tmp', jobId);
		expect(fs.existsSync(tmp)).toBe(false);
	});

	it('F15: cancelling again is harmless and reports the terminal state', async () => {
		const jobId = await submit('out/f15-twice.mp4');
		await waitForJob(ctx.client, jobId, {until: (j) => j.status === 'running'});
		const first = await call(ctx.client, 'cancel_render_job', {jobId});
		expect(first.data.accepted).toBe(true);
		const second = await call(ctx.client, 'cancel_render_job', {jobId});
		expect(second.isError).toBe(false);
		expect(second.data).toMatchObject({accepted: false, status: 'cancelled'});
	});

	it('F15: cancelling a succeeded job does not change it or its artifact', async () => {
		const sub = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f15-done.png'});
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status).toBe('succeeded');
		const before = fs.readFileSync(path.join(outDir, 'f15-done.png'));
		const res = await call(ctx.client, 'cancel_render_job', {jobId: job.jobId});
		expect(res.data).toMatchObject({accepted: false, status: 'succeeded'});
		const after = (await call(ctx.client, 'get_render_job', {jobId: job.jobId})).data;
		expect(after.status).toBe('succeeded');
		expect(after.artifact).toEqual(job.artifact);
		expect(fs.readFileSync(path.join(outDir, 'f15-done.png')).equals(before)).toBe(true);
	});

	it('F15: unknown job → JOB_NOT_FOUND', async () => {
		const res = await call(ctx.client, 'cancel_render_job', {jobId: 'job_nope'});
		expect(res.data.error.code).toBe('JOB_NOT_FOUND');
	});
});
