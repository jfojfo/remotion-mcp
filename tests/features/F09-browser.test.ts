import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
	call,
	connect,
	copyFixture,
	makeSandbox,
	seedManagedBrowser,
	startServer,
	waitForJob,
	writeServiceConfig,
	type RunningServer,
	type Sandbox,
} from '../helpers/harness.js';

const prepare = async (url: string, project: string) => {
	const client = await connect(url);
	const sub = await call(client, 'prepare_project', {project, entry: 'src/index.ts'});
	const {job} = await waitForJob(client, sub.data.jobId);
	await client.close();
	return job;
};

describe('F09 browser management', () => {
	let sb: Sandbox;
	let server: RunningServer;

	beforeAll(async () => {
		sb = makeSandbox('f09');
		copyFixture('basic', sb.projectAbs('a'));
		copyFixture('basic', sb.projectAbs('b'));
		writeServiceConfig(sb, {browserExecutable: null});
		const seeded = seedManagedBrowser(sb);
		if (!seeded) throw new Error('managed browser test cache missing; run scripts/seed-test-browser.mjs');
		server = await startServer(sb);
	});
	afterAll(async () => {
		await server?.stop();
	});

	it('F09: the managed browser is launched and probed with a real page during prepare', async () => {
		const client = await connect(server.url);
		const before = await call(client, 'get_server_info');
		expect(before.data.browser).toMatchObject({mode: 'managed', present: true, status: 'unchecked'});
		await client.close();

		const job = await prepare(server.url, '~/work/project/a');
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.result.browser.mode).toBe('managed');
		expect(job.result.browser.version).toMatch(/Chrom/);

		const client2 = await connect(server.url);
		const after = await call(client2, 'get_server_info');
		expect(after.data.browser).toMatchObject({mode: 'managed', present: true, status: 'ready', location: '.remotion-mcp/cache/browsers/'});
		expect(after.text).not.toContain(sb.serviceDir);
		await client2.close();
	});

	it('F09: two projects use the same managed browser', async () => {
		const jobA = await prepare(server.url, '~/work/project/a');
		const jobB = await prepare(server.url, '~/work/project/b');
		expect(jobB.status, JSON.stringify(jobB.error)).toBe('succeeded');
		expect(jobB.result.browser).toEqual(jobA.result.browser);
		const state = JSON.parse(fs.readFileSync(path.join(sb.serviceDir, '.remotion-mcp', 'data', 'state', 'browser.json'), 'utf8'));
		expect(state.executable.startsWith(path.join(fs.realpathSync(sb.serviceDir), '.remotion-mcp', 'cache', 'browsers'))).toBe(true);
	});

	it('F09: renders pass the managed browser explicitly; no per-project browser download', async () => {
		const client = await connect(server.url);
		const sub = await call(client, 'render_still', {
			project: '~/work/project/a',
			entry: 'src/index.ts',
			compositionId: 'Basic',
			output: 'out/f09.png',
		});
		expect(sub.isError, sub.text).toBe(false);
		const state = JSON.parse(fs.readFileSync(path.join(sb.serviceDir, '.remotion-mcp', 'data', 'state', 'browser.json'), 'utf8'));
		// The CLI gets the job's GPU-instrumenting launcher, which starts the managed browser itself.
		let sawFlag = false, sawBrowser = false;
		const deadline = Date.now() + 120_000;
		while (Date.now() < deadline && !(sawFlag && sawBrowser)) {
			const ps = execFileSync('ps', ['-eo', 'args'], {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024}).split('\n');
			const line = ps.find((l) => l.includes('remotion-cli.js') && l.includes(' still '));
			if (line) {
				expect(line).toMatch(/--browser-executable=\S+\/browser-launcher\.cjs(\s|$)/);
				sawFlag = true;
			}
			if (ps.some((l) => l.startsWith(state.executable + ' '))) sawBrowser = true;
			await new Promise((r) => setTimeout(r, 100));
		}
		expect(sawFlag, 'remotion still was not seen with the browser launcher').toBe(true);
		expect(sawBrowser, `managed browser ${state.executable} was not seen running`).toBe(true);
		const {job} = await waitForJob(client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		const projects = path.join(sb.serviceDir, '.remotion-mcp', 'cache', 'projects');
		for (const id of fs.readdirSync(projects)) {
			const wsRoot = path.join(projects, id, 'workspaces');
			for (const key of fs.existsSync(wsRoot) ? fs.readdirSync(wsRoot) : []) {
				expect(fs.existsSync(path.join(wsRoot, key, 'node_modules', '.remotion', 'chrome-headless-shell'))).toBe(false);
			}
		}
		await client.close();
	});

	it('F09: missing or non-launchable configured browser → BROWSER_UNAVAILABLE with a reason', async () => {
		for (const [label, exe, reason] of [
			['f09-missing', '/nonexistent/chrome', /does not exist/],
			['f09-broken', process.platform === 'darwin' ? '/usr/bin/false' : '/bin/false', /exited during probe|did not render/],
		] as const) {
			const bsb = makeSandbox(label);
			copyFixture('basic', bsb.projectAbs('demo'));
			writeServiceConfig(bsb, {browserExecutable: exe});
			const s = await startServer(bsb);
			try {
				const job = await prepare(s.url, '~/work/project/demo');
				expect(job.status).toBe('failed');
				expect(job.error.code).toBe('BROWSER_UNAVAILABLE');
				expect(job.error.details.reason).toMatch(reason);
				const client = await connect(s.url);
				const info = await call(client, 'get_server_info');
				expect(info.data.browser.status).not.toBe('ready');
				await client.close();
			} finally {
				await s.stop();
			}
		}
	});

	it.skipIf(process.env.REMOTION_MCP_TEST_BROWSER_DOWNLOAD !== '1')('F09: managed download happens only inside prepare_project', async () => {
		const dsb = makeSandbox('f09-download');
		copyFixture('basic', dsb.projectAbs('demo'));
		writeServiceConfig(dsb, {browserExecutable: null});
		const s = await startServer(dsb);
		try {
			const job = await prepare(s.url, '~/work/project/demo');
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			expect(job.result.browser.mode).toBe('managed');
		} finally {
			await s.stop();
		}
	});
});
