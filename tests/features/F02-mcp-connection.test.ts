import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {TOOL_NAMES} from '../../src/tools.js';
import {call, connect, copyFixture, makeSandbox, seedManagedBrowser, startServer, testBrowserConfig, waitForJob, writeServiceConfig, TEST_TOKEN, type RunningServer, type Sandbox} from '../helpers/harness.js';

describe('F02 remote MCP connection', () => {
	let sb: Sandbox;
	let server: RunningServer;

	beforeAll(async () => {
		sb = makeSandbox('f02');
		copyFixture('basic', sb.projectAbs('demo'));
		writeServiceConfig(sb, {...testBrowserConfig(), snapshot: {maxFiles: 4321, maxBytes: 8 * 1024 ** 2}, uploads: {maxStoredBytes: 64 * 1024 ** 2}});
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
		for (const [name, keys] of [
			['submit_render', ['frameRange', 'concurrency', 'timeoutInMilliseconds', 'crf', 'scale', 'pixelFormat', 'colorSpace', 'imageFormat', 'overwrite', 'delivery']],
			['render_still', ['scale', 'gl', 'delivery', 'overwrite']],
			['get_render_job', ['view', 'waitMs', 'waitFor', 'sinceRevision', 'logCursor', 'maxLogBytes']],
		] as const) {
			const tool = tools.find(t => t.name === name)!;
			for (const key of keys) {
				expect((tool.inputSchema.properties![key] as {description?: string}).description?.length, `${name}.${key}`).toBeGreaterThan(20);
				expect(tool.description, `${name} overview includes ${key}`).toContain(key);
			}
		}
		const info = await call(client, 'get_server_info');
		expect(info.isError).toBe(false);
		expect(info.data.server.name).toBe('remotion-mcp');
		await client.close();
	});

	it('F02: discovers and executes the advertised HTTP upload example without consulting external docs', async () => {
		const client = await connect(server.url);
		try {
			expect(client.getInstructions()).toContain('get_server_info and read fileTransfer');
			const tools = (await client.listTools()).tools;
			expect(tools.find(t => t.name === 'get_server_info')?.description).toContain('fileTransfer');
			const result = await call(client, 'get_server_info');
			const contract = result.data.fileTransfer;
			expect(JSON.parse(result.text).fileTransfer).toEqual(contract);
			expect(contract.upload.limits).toMatchObject({maxFiles: 4321, maxCompressedBytes: 8 * 1024 ** 2, maxStoredBytes: 64 * 1024 ** 2});
			expect(contract.fileBytesInMcp).toBe(false);
			expect(contract.upload.authentication.required).toBe(false);
			expect(contract.examples.upload).not.toContain('Authorization');
			const workspace = path.join(sb.root, 'http-client');
			copyFixture('basic', path.join(workspace, 'upload-staging'));
			const output = execFileSync('sh', ['-ec', contract.examples.upload], {cwd: workspace, env: {...process.env, SERVICE_BASE: server.url.replace(/\/mcp$/, '')}, encoding: 'utf8'});
			const uploaded = JSON.parse(output);
			for (const key of Object.keys(contract.upload.response.fields)) expect(uploaded).toHaveProperty(key);
			expect(uploaded.project).toBe(`upload:${uploaded.projectId}/${uploaded.projectVersion}`);
			const missingType = await fetch(new URL(contract.upload.path + '?name=demo', server.url), {method: contract.upload.method});
			expect(missingType.status).toBe(415);
			const deleted = await fetch(new URL('/projects/' + uploaded.project.slice('upload:'.length), server.url), {method: contract.deleteProject.method, headers: {Authorization: `Bearer ${TEST_TOKEN}`}});
			expect(deleted.status).toBe(contract.deleteProject.response.status);
			expect(await deleted.json()).toEqual({project: uploaded.project, status: 'deleted'});
		} finally { await client.close(); }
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
			['submit_render', {project: '~/work/project/demo', entry: 'src/index.ts', compositionId: 'Basic', timeoutInMilliseconds: 6999}],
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
