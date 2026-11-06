import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, preparedProject, waitForJob} from '../helpers/harness.js';

describe('F12 asynchronous submission', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f12'});
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	it('F12: submit_render returns a jobId within 2 s for a job that runs longer than 5 s', async () => {
		const t0 = Date.now();
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f12.mp4'});
		const elapsed = Date.now() - t0;
		expect(sub.isError, sub.text).toBe(false);
		expect(elapsed).toBeLessThan(2000);
		expect(['queued', 'running']).toContain(sub.data.status);
		// Immediately queryable.
		const q = await call(ctx.client, 'get_render_job', {jobId: sub.data.jobId});
		expect(q.isError).toBe(false);
		expect(['queued', 'running']).toContain(q.data.status);
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		const duration = Date.parse(job.finishedAt) - Date.parse(job.createdAt);
		expect(duration).toBeGreaterThan(5000);
	});

	it('F12: prepare_project and render_still also return immediately', async () => {
		for (const [tool, args] of [
			['prepare_project', {project: ctx.project, entry: 'src/index.ts'}],
			['render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f12.png'}],
		] as const) {
			const t0 = Date.now();
			const sub = await call(ctx.client, tool, args);
			expect(Date.now() - t0, tool).toBeLessThan(2000);
			expect(sub.data.jobId).toMatch(/^job_/);
			await waitForJob(ctx.client, sub.data.jobId);
		}
	});

	it('F12: if the job record cannot be stored, submission fails and nothing starts', async () => {
		const jobsDir = path.join(ctx.sandbox.serviceDir, '.remotion-mcp', 'data', 'state', 'jobs');
		const projectCache = path.join(ctx.sandbox.serviceDir, '.remotion-mcp', 'cache', 'projects');
		const tmpDirsBefore = fs.readdirSync(projectCache).flatMap((id) => {
			const t = path.join(projectCache, id, 'tmp');
			return fs.existsSync(t) ? fs.readdirSync(t) : [];
		});
		const before = fs.readdirSync(jobsDir).length;
		fs.chmodSync(jobsDir, 0o555);
		try {
			const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f12-storage.mp4'});
			expect(sub.isError).toBe(true);
			expect(sub.data.error.code).toBe('STORAGE_FAILED');
		} finally {
			fs.chmodSync(jobsDir, 0o755);
		}
		await new Promise((r) => setTimeout(r, 1000));
		expect(fs.readdirSync(jobsDir).length).toBe(before);
		const tmpDirsAfter = fs.readdirSync(projectCache).flatMap((id) => {
			const t = path.join(projectCache, id, 'tmp');
			return fs.existsSync(t) ? fs.readdirSync(t) : [];
		});
		expect(tmpDirsAfter).toEqual(tmpDirsBefore);
		// Output is not reserved by the failed submission.
		const retry = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f12-storage.mp4'});
		expect(retry.isError, retry.text).toBe(false);
		await call(ctx.client, 'cancel_render_job', {jobId: retry.data.jobId});
	});
});
