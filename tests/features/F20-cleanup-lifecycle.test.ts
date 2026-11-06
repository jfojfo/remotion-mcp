import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, copyFixture, preparedProject, waitForJob} from '../helpers/harness.js';

describe('F20 cleanup lifecycle', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let cacheDir: string;
	let oldJobId: string;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f20'});
		const projects = path.join(ctx.sandbox.serviceDir, '.remotion-mcp', 'cache', 'projects');
		cacheDir = path.join(projects, fs.readdirSync(projects)[0]);
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	it('F20: a busy project is refused with PROJECT_BUSY and nothing is deleted', async () => {
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f20.mp4'});
		oldJobId = sub.data.jobId;
		await waitForJob(ctx.client, oldJobId, {until: (j) => j.status === 'running'});
		const [key] = fs.readdirSync(path.join(cacheDir, 'workspaces'));
		const marker = path.join(cacheDir, 'workspaces', key, '.remotion-mcp-env.json');
		const res = await call(ctx.client, 'cleanup_project', {project: ctx.project});
		expect(res.isError).toBe(true);
		expect(res.data.error.code).toBe('PROJECT_BUSY');
		expect(res.data.error.details.jobIds).toContain(oldJobId);
		expect(fs.existsSync(marker)).toBe(true);
		const {job} = await waitForJob(ctx.client, oldJobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
	});

	it('F20: cleanup reports cleaned, then nothing_to_clean', async () => {
		const first = await call(ctx.client, 'cleanup_project', {project: ctx.project});
		expect(first.data.status).toBe('cleaned');
		expect(first.data.reclaimedBytes).toBeGreaterThan(0);
		const second = await call(ctx.client, 'cleanup_project', {project: ctx.project});
		expect(second.isError, second.text).toBe(false);
		expect(second.data).toMatchObject({status: 'nothing_to_clean', reclaimedBytes: 0, removed: [], failures: []});
	});

	it('F20: unknown or disallowed projects are refused without deleting anything', async () => {
		copyFixture('basic', ctx.sandbox.projectAbs('never-used'));
		const unknown = await call(ctx.client, 'cleanup_project', {project: '~/work/project/never-used'});
		expect(unknown.data.error.code).toBe('PROJECT_NOT_FOUND');
		const outside = await call(ctx.client, 'cleanup_project', {project: '~/elsewhere/demo'});
		expect(outside.data.error.code).toBe('PROJECT_PATH_NOT_ALLOWED');
		const traversal = await call(ctx.client, 'cleanup_project', {project: '~/work/project/../../.ssh'});
		expect(['PROJECT_PATH_INVALID', 'PROJECT_PATH_NOT_ALLOWED']).toContain(traversal.data.error.code);
	});

	it('F20: after cleanup the project must be prepared again, then renders work; old jobs stay queryable', async () => {
		const notReady = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
		expect(notReady.data.error.code).toBe('PROJECT_NOT_READY');
		const still = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f20-before.png'});
		const failed = (await waitForJob(ctx.client, still.data.jobId)).job;
		expect(failed.error.code).toBe('PROJECT_NOT_READY');

		const prep = await call(ctx.client, 'prepare_project', {project: ctx.project, entry: 'src/index.ts'});
		const prepared = (await waitForJob(ctx.client, prep.data.jobId)).job;
		expect(prepared.status, JSON.stringify(prepared.error)).toBe('succeeded');
		expect(prepared.result.dependenciesReused).toBe(false);

		const again = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f20-after.png'});
		const ok = (await waitForJob(ctx.client, again.data.jobId)).job;
		expect(ok.status, JSON.stringify(ok.error)).toBe('succeeded');

		const old = await call(ctx.client, 'get_render_job', {jobId: oldJobId});
		expect(old.data.status).toBe('succeeded');
		expect(old.data.artifact.output).toBe('out/f20.mp4');
		expect(fs.existsSync(path.join(ctx.sandbox.projectAbs('demo'), 'out', 'f20.mp4'))).toBe(true);
	});
});
