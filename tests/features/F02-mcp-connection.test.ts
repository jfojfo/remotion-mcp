import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {TOOL_NAMES} from '../../src/tools.js';
import {call, connect, copyFixture, makeSandbox, seedManagedBrowser, startServer, testBrowserConfig, waitForJob, writeServiceConfig, type RunningServer, type Sandbox} from '../helpers/harness.js';

describe('F02 remote MCP connection', () => {
	let sb: Sandbox;
	let server: RunningServer;

	beforeAll(async () => {
		sb = makeSandbox('f02');
		copyFixture('basic', sb.projectAbs('demo'));
		writeServiceConfig(sb, testBrowserConfig());
		seedManagedBrowser(sb);
		server = await startServer(sb);
	});
	afterAll(async () => {
		await server?.stop();
	});

	it('F02: real SDK client initializes, lists exactly the planned tools and calls get_server_info', async () => {
		const client = await connect(server.url);
		const version = client.getServerVersion();
		expect(version?.name).toBe('remotion-mcp');
		const {tools} = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
		for (const tool of tools) {
			expect(tool.inputSchema.type).toBe('object');
			expect(tool.outputSchema?.type, `${tool.name} outputSchema`).toBe('object');
		}
		const info = await call(client, 'get_server_info');
		expect(info.isError).toBe(false);
		expect(info.data.server.name).toBe('remotion-mcp');
		await client.close();
	});

	it('F02: after listing tools, SDK clients receive domain errors without output-schema failures', async () => {
		const client = await connect(server.url);
		try {
			await client.listTools();
			for (const [name, args, code] of [
				['get_render_job', {jobId: 'job_missing_f02'}, 'JOB_NOT_FOUND'],
				['list_compositions', {project: '~/work/project/demo', entry: 'src/index.ts'}, 'PROJECT_NOT_READY'],
			] as const) {
				const res = await call(client, name, args);
				expect(res.isError).toBe(true);
				expect(res.data.error.code).toBe(code);
			}
		} finally {
			await client.close();
		}
	});

	it('F02: invalid arguments are rejected before anything executes', async () => {
		const client = await connect(server.url);
		const jobsDir = path.join(sb.serviceDir, '.remotion-mcp', 'data', 'state', 'jobs');
		const before = fs.readdirSync(jobsDir).length;
		const cases: [string, Record<string, unknown>][] = [
			['render_still', {project: '~/work/project/demo', entry: 'src/index.ts', compositionId: 'Basic', frame: -1, output: 'out/a.png'}],
			['render_still', {project: '~/work/project/demo', entry: 'src/index.ts', compositionId: 'Basic', frame: 1.5, output: 'out/a.png'}],
			['submit_render', {project: '~/work/project/demo', entry: 'src/index.ts', output: 'out/a.mp4'}],
			['submit_render', {project: '~/work/project/demo', entry: 'src/index.ts', compositionId: 'Basic', output: 'out/a.mp4', ouput: 'typo'}],
			['prepare_project', {project: 42, entry: 'src/index.ts'}],
			['get_render_job', {}],
		];
		for (const [name, args] of cases) {
			const res = await call(client, name, args);
			expect(res.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
			expect(res.text).toMatch(/validation|Invalid/i);
		}
		expect(fs.readdirSync(jobsDir).length).toBe(before);
		await client.close();
	});

	it('F02: client can disconnect and reconnect; closing the session does not cancel accepted jobs', async () => {
		const first = await connect(server.url);
		const submitted = await call(first, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
		expect(submitted.isError).toBe(false);
		const jobId = submitted.data.jobId;
		await first.close();

		const second = await connect(server.url);
		const {job} = await waitForJob(second, jobId);
		expect(job.status).toBe('succeeded');
		expect(job.cancelRequested).toBe(false);
		await second.close();
	});
});
