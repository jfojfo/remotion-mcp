import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterAll, describe, expect, it} from 'vitest';
import {ConfigError, loadConfig} from '../../src/config.js';
import {call, connect, copyFixture, makeSandbox, startServer, writeServiceConfig, REAL_NPM_CACHE, REPO_ROOT, TEST_TOKEN} from '../helpers/harness.js';

const treeListing = (dir: string): string[] => {
	const out: string[] = [];
	const walk = (p: string, rel: string) => {
		for (const e of fs.readdirSync(p, {withFileTypes: true})) {
			const r = rel ? `${rel}/${e.name}` : e.name;
			out.push(r);
			if (e.isDirectory()) walk(path.join(p, e.name), r);
		}
	};
	walk(dir, '');
	return out.sort();
};

describe('F01 service configuration', () => {
	const cleanups: (() => Promise<unknown>)[] = [];
	afterAll(async () => {
		for (const c of cleanups) await c();
	});

	it('F01: creates runtime data only inside <cwd>/.remotion-mcp/ and restarts from the same state', async () => {
		const sb = makeSandbox('f01-layout');
		copyFixture('basic', sb.projectAbs('demo'));
		fs.rmSync(path.join(sb.projectAbs('demo'), 'package-lock.json'));
		const homeBefore = treeListing(sb.home);

		const server = await startServer(sb);
		cleanups.push(() => server.stop());
		expect(fs.readdirSync(sb.serviceDir).sort()).toEqual(['.remotion-mcp', 'artifacts']);
		const runtime = path.join(sb.serviceDir, '.remotion-mcp');
		for (const sub of ['cache/projects', 'cache/browsers', 'data/state', 'data/logs', 'data/config.json']) {
			expect(fs.existsSync(path.join(runtime, sub)), sub).toBe(true);
		}

		// A job whose processes would run elsewhere: the record still lands in .remotion-mcp/data.
		const client = await connect(server.url);
		const submitted = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
		expect(submitted.isError).toBe(false);
		const jobId = submitted.data.jobId;
		expect(fs.existsSync(path.join(runtime, 'data', 'state', 'jobs', `${jobId}.json`))).toBe(true);

		// Nothing was written to the project or anywhere else in Home.
		await new Promise((r) => setTimeout(r, 1500));
		expect(treeListing(sb.home)).toEqual(homeBefore);
		expect(fs.readdirSync(sb.root).sort()).toEqual(['home', 'service']);
		await client.close();
		await server.stop();

		const restarted = await startServer(sb);
		cleanups.push(() => restarted.stop());
		const client2 = await connect(restarted.url);
		const job = await call(client2, 'get_render_job', {jobId});
		expect(job.isError).toBe(false);
		expect(job.data.jobId).toBe(jobId);
		expect(job.data.status).toBe('failed');
		expect(job.data.error.code).toBe('PROJECT_LOCK_REQUIRED');
		await client2.close();
		await restarted.stop();
	});

	it('F01: storage paths are fixed at startup and do not follow later cwd changes', () => {
		const sb = makeSandbox('f01-cwd');
		const config = loadConfig({baseDir: sb.serviceDir, env: {REMOTION_MCP_TOKEN: TEST_TOKEN}, homeDir: sb.home});
		const before = JSON.stringify(config.storage);
		const original = process.cwd();
		try {
			process.chdir(os.tmpdir());
			expect(JSON.stringify(config.storage)).toBe(before);
			expect(config.storage.cacheDir).toBe(path.join(sb.serviceDir, '.remotion-mcp', 'cache'));
			expect(config.storage.dataDir).toBe(path.join(sb.serviceDir, '.remotion-mcp', 'data'));
		} finally {
			process.chdir(original);
		}
	});

	const expectStartFailure = async (
		label: string,
		config: Record<string, unknown> | null,
		env: Record<string, string>,
		field: RegExp,
		cwd?: (sb: ReturnType<typeof makeSandbox>) => string,
	) => {
		const sb = makeSandbox(label);
		copyFixture('basic', sb.projectAbs('demo'));
		const projectBefore = treeListing(sb.projectAbs('demo'));
		if (config) writeServiceConfig(sb, config);
		const server = await startServer(sb, {env, expectFailure: true, cwd: cwd?.(sb)});
		const code = await server.stop();
		expect(code).toBe(2);
		expect(server.output()).toMatch(field);
		expect(server.output()).not.toContain(TEST_TOKEN);
		expect(treeListing(sb.projectAbs('demo'))).toEqual(projectBefore);
	};

	it('F01: invalid port fails startup and names the field', async () => {
		await expectStartFailure('f01-port', null, {REMOTION_MCP_PORT: '70000'}, /port: must be an integer/);
		await expectStartFailure('f01-port2', {port: 'abc'}, {REMOTION_MCP_PORT: ''}, /port/);
	});

	it('F01: non-positive concurrency fails startup and names the field', async () => {
		await expectStartFailure('f01-conc', {maxConcurrentJobs: 0}, {}, /maxConcurrentJobs: must be a positive integer/);
		await expectStartFailure('f01-conc2', {maxConcurrentJobs: -2}, {}, /maxConcurrentJobs/);
	});

	it('F01: runtime data directory inside an allowed shared root fails startup', async () => {
		await expectStartFailure('f01-shared', null, {}, /workingDirectory: runtime data directory/, (sb) => {
			const dir = path.join(sb.projectsRoot, 'service-here');
			fs.mkdirSync(dir, {recursive: true});
			return dir;
		});
	});

	it('F01: missing token fails startup; token is never printed', async () => {
		await expectStartFailure('f01-token', null, {REMOTION_MCP_TOKEN: ''}, /token: set REMOTION_MCP_TOKEN/);
		await expectStartFailure('f01-short', null, {REMOTION_MCP_TOKEN: 'short'}, /token: must be at least 16/);
	});

	it('F01: token file must not be group/other readable', () => {
		const sb = makeSandbox('f01-tokenfile');
		const tokenFile = path.join(sb.root, 'token');
		fs.writeFileSync(tokenFile, 'x'.repeat(32));
		fs.chmodSync(tokenFile, 0o644);
		expect(() => loadConfig({baseDir: sb.serviceDir, env: {REMOTION_MCP_TOKEN_FILE: tokenFile}, homeDir: sb.home})).toThrow(ConfigError);
		fs.chmodSync(tokenFile, 0o600);
		const cfg = loadConfig({baseDir: sb.serviceDir, env: {REMOTION_MCP_TOKEN_FILE: tokenFile}, homeDir: sb.home});
		expect(cfg.tokenSource).toBe('file');
		expect(cfg.host).toBe('127.0.0.1');
	});

	it('F01: install layout reads config.json and token next to the launcher', () => {
		const sb = makeSandbox('f01-install-layout');
		const install = path.join(sb.root, 'install');
		fs.mkdirSync(install);
		fs.writeFileSync(path.join(install, 'config.json'), JSON.stringify({port: 9123}), {mode: 0o600});
		fs.writeFileSync(path.join(install, 'token'), 'y'.repeat(32) + '\n', {mode: 0o600});
		const layout = {baseDir: install, configFile: 'config.json', defaultTokenFile: 'token', homeDir: sb.home};
		const cfg = loadConfig({...layout, env: {}});
		expect(cfg.port).toBe(9123);
		expect(cfg.token).toBe('y'.repeat(32));
		expect(cfg.storage.configFile).toBe(path.join(install, 'config.json'));
		expect(cfg.storage.runtimeDir).toBe(path.join(install, '.remotion-mcp'));
		// An explicit tokenFile (config or env) still wins over ./token.
		const other = path.join(sb.root, 'other-token');
		fs.writeFileSync(other, 'z'.repeat(32), {mode: 0o600});
		expect(loadConfig({...layout, env: {REMOTION_MCP_TOKEN_FILE: other}}).token).toBe('z'.repeat(32));
		fs.rmSync(path.join(install, 'token'));
		expect(() => loadConfig({...layout, env: {}})).toThrow(/tokenFile: cannot read token file: ENOENT/);
	});

	it('F01: packaged release runs from its own directory and upgrades keep config, token and data', async () => {
		const sb = makeSandbox('f01-package');
		const install = path.join(sb.root, 'install');
		const env: Record<string, string | undefined> = {...process.env, HOME: sb.home, npm_config_cache: REAL_NPM_CACHE};
		for (const k of Object.keys(env)) if (k.startsWith('REMOTION_MCP_')) delete env[k];
		const pack = () => execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'package.mjs'), `--out=${install}`, '--skip-build'], {env, stdio: 'pipe'});
		pack();
		expect(fs.existsSync(path.join(install, 'app', 'dist', 'index.js'))).toBe(true);
		expect(fs.existsSync(path.join(install, 'app', 'helpers', 'list-compositions.cjs'))).toBe(true);
		expect(fs.existsSync(path.join(install, 'app', 'node_modules', 'vitest'))).toBe(false);
		fs.writeFileSync(path.join(install, 'config.json'), JSON.stringify({port: 0}), {mode: 0o600});
		fs.writeFileSync(path.join(install, 'token'), TEST_TOKEN, {mode: 0o600});

		const start = async () => {
			const endpoint = path.join(install, '.remotion-mcp', 'data', 'endpoint.json');
			fs.rmSync(endpoint, {force: true});
			// Started from an unrelated cwd: nothing may be created there.
			const proc = spawn(path.join(install, 'remotion-mcp'), [], {cwd: sb.serviceDir, env, stdio: ['ignore', 'pipe', 'pipe']});
			let out = '';
			proc.stderr!.on('data', (c) => (out += c));
			const exited = new Promise((r) => proc.on('exit', r));
			const deadline = Date.now() + 30_000;
			while (!fs.existsSync(endpoint) && proc.exitCode === null && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
			if (!fs.existsSync(endpoint)) {
				proc.kill('SIGKILL');
				throw new Error(`packaged server did not start:\n${out}`);
			}
			const {port} = JSON.parse(fs.readFileSync(endpoint, 'utf8'));
			return {url: `http://127.0.0.1:${port}/mcp`, output: () => out, stop: () => (proc.kill('SIGTERM'), exited)};
		};

		const first = await start();
		const client = await connect(first.url);
		const info = await call(client, 'get_server_info');
		expect(info.isError).toBe(false);
		expect(info.data.server.name).toBe('remotion-mcp');
		const localInput = path.join(sb.root, 'relative-client-input');
		copyFixture('basic', localInput);
		const uploaded = JSON.parse(execFileSync(path.join(install, 'remotion-mcp-client'), ['upload', '.', '--name=relative-client-input'], {cwd: localInput, env: {...env, REMOTION_MCP_URL: first.url, REMOTION_MCP_TOKEN: TEST_TOKEN}, encoding: 'utf8'}));
		expect(uploaded.project).toMatch(/^upload:/);
		await client.close();
		await first.stop();
		expect(first.output()).not.toContain(TEST_TOKEN);
		expect(fs.readdirSync(sb.serviceDir)).toEqual([]);

		const before = treeListing(path.join(install, '.remotion-mcp'));
		const configBefore = fs.readFileSync(path.join(install, 'config.json'), 'utf8');
		pack();
		expect(fs.readFileSync(path.join(install, 'config.json'), 'utf8')).toBe(configBefore);
		expect(fs.readFileSync(path.join(install, 'token'), 'utf8')).toBe(TEST_TOKEN);
		expect(treeListing(path.join(install, '.remotion-mcp'))).toEqual(before);
		expect(fs.readdirSync(install).sort()).toEqual(['.remotion-mcp', 'app', 'artifacts', 'config.example.json', 'config.json', 'remotion-mcp', 'remotion-mcp-client', 'token']);

		const second = await start();
		await second.stop();
	});
});
