import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
	call,
	connect,
	prepareAnother,
	preparedProject,
	startServer,
	testBrowserConfig,
	waitForJob,
	writeServiceConfig,
	type RunningServer,
} from '../helpers/harness.js';

type Client = Awaited<ReturnType<typeof connect>>;

const render = async (client: Client, project: string, output: string) => {
	const sub = await call(client, 'submit_render', {project, entry: 'src/index.ts', compositionId: 'Basic', output});
	expect(sub.isError, sub.text).toBe(false);
	return sub.data.jobId as string;
};

const job = async (client: Client, jobId: string) => (await call(client, 'get_render_job', {jobId, maxLogBytes: 1})).data;

const overlaps = (a: any, b: any) => Date.parse(a.startedAt) < Date.parse(b.finishedAt) && Date.parse(b.startedAt) < Date.parse(a.finishedAt);

describe('F13 queue and concurrency', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let projectB: string;
	let server: RunningServer;
	let client: Client;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f13', name: 'a', config: {maxConcurrentJobs: 1}});
		projectB = await prepareAnother(ctx.client, ctx.sandbox, 'b');
		server = ctx.server;
		client = ctx.client;
	});
	afterAll(async () => {
		await server?.stop();
	});

	it('F13: with maxConcurrentJobs=1 the second job stays queued until the first finishes', async () => {
		const first = await render(client, ctx.project, 'out/f13-serial-a.mp4');
		const second = await render(client, projectB, 'out/f13-serial-b.mp4');
		await waitForJob(client, first, {until: (j) => j.status === 'running'});
		const queued = await job(client, second);
		expect(queued.status).toBe('queued');
		expect(queued.queuePosition).toBe(1);
		const info = await call(client, 'get_server_info');
		expect(info.data.jobs).toEqual({queued: 1, running: 1});
		const a = (await waitForJob(client, first)).job;
		const b = (await waitForJob(client, second)).job;
		expect([a.status, b.status]).toEqual(['succeeded', 'succeeded']);
		expect(Date.parse(b.startedAt)).toBeGreaterThanOrEqual(Date.parse(a.finishedAt));
	});

	it('F13: a preview takes the next slot ahead of a queued video without interrupting the active render', async () => {
		const first = await render(client, ctx.project, 'out/before-preview.mp4');
		const queued = await render(client, ctx.project, 'out/after-preview.mp4');
		const preview = await call(client, 'render_contact_sheet', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', frames: [1, 8]});
		expect(preview.isError, preview.text).toBe(false);
		expect((await job(client, preview.data.jobId)).queuePosition).toBe(1);
		expect((await job(client, queued)).queuePosition).toBe(2);
		const last = (await waitForJob(client, queued)).job;
		const sheet = await job(client, preview.data.jobId);
		const active = await job(client, first);
		expect([active.status, sheet.status, last.status]).toEqual(['succeeded', 'succeeded', 'succeeded']);
		expect(Date.parse(active.finishedAt)).toBeLessThanOrEqual(Date.parse(sheet.startedAt));
		expect(Date.parse(sheet.finishedAt)).toBeLessThanOrEqual(Date.parse(last.startedAt));
	});

	it('F13: with maxConcurrentJobs=2 two different projects render at the same time', async () => {
		await server.stop();
		writeServiceConfig(ctx.sandbox, {...testBrowserConfig(), maxConcurrentJobs: 2});
		server = await startServer(ctx.sandbox);
		client = await connect(server.url);
		const first = await render(client, ctx.project, 'out/f13-parallel-a.mp4');
		const second = await render(client, projectB, 'out/f13-parallel-b.mp4');
		await waitForJob(client, second, {until: (j) => j.status !== 'queued'});
		const a = (await waitForJob(client, first)).job;
		const b = (await waitForJob(client, second)).job;
		expect([a.status, b.status], JSON.stringify([a.error, b.error])).toEqual(['succeeded', 'succeeded']);
		expect(overlaps(a, b)).toBe(true);
		expect(a.artifact.sha256).not.toBe('');
	});

	it('F13: jobs of the same project never run at the same time, even with free slots', async () => {
		const first = await render(client, ctx.project, 'out/f13-same-1.mp4');
		const sub = await call(client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f13-same-2.png'});
		const second = sub.data.jobId;
		await waitForJob(client, first, {until: (j) => j.status === 'running'});
		expect((await job(client, second)).status).toBe('queued');
		const a = (await waitForJob(client, first)).job;
		const b = (await waitForJob(client, second)).job;
		expect([a.status, b.status]).toEqual(['succeeded', 'succeeded']);
		expect(overlaps(a, b)).toBe(false);
	});
});
