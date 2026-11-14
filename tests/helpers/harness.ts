import {execFileSync, spawn, type ChildProcess} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const FIXTURES = path.join(REPO_ROOT, 'tests', 'fixtures');
/** Outside the repository so module resolution cannot reach the repo's node_modules. */
export const TMP_ROOT = process.env.REMOTION_MCP_TEST_TMP ?? path.join(os.tmpdir(), 'remotion-mcp-tests');
export const SERVER_ENTRY = path.join(REPO_ROOT, 'dist', 'index.js');
export const TEST_TOKEN = 'test-token-0123456789abcdef';

/** Real npm cache of the account running the tests, so sandboxes do not refetch packages. */
export const REAL_NPM_CACHE = path.join(os.homedir(), '.npm');

/**
 * Browser used by render tests. Defaults to the managed browser; set
 * REMOTION_MCP_TEST_BROWSER to an absolute path to use a configured browser instead.
 */
export const testBrowserConfig = (): {browserExecutable: string | null} => {
	const fromEnv = process.env.REMOTION_MCP_TEST_BROWSER;
	if (fromEnv) return {browserExecutable: fromEnv};
	return {browserExecutable: null};
};

/** Pre-downloaded managed browser shared by all sandboxes (<TMP_ROOT>/browser-cache). */
export const SHARED_BROWSER_CACHE = path.join(TMP_ROOT, 'browser-cache');

export type Sandbox = {
	root: string;
	home: string;
	serviceDir: string;
	projectsRoot: string;
	projectAbs: (name: string) => string;
};

export const makeSandbox = (label: string, {homeName = 'home'}: {homeName?: string} = {}): Sandbox => {
	const root = path.join(TMP_ROOT, `${label}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`);
	const home = path.join(root, homeName);
	const projectsRoot = path.join(home, 'work', 'project');
	const serviceDir = path.join(root, 'service');
	fs.mkdirSync(projectsRoot, {recursive: true});
	fs.mkdirSync(serviceDir, {recursive: true});
	return {root, home, serviceDir, projectsRoot, projectAbs: (name) => path.join(projectsRoot, name)};
};

export const copyFixture = (fixture: string, dest: string) => {
	fs.cpSync(path.join(FIXTURES, fixture), dest, {
		recursive: true,
		filter: (src) => {
			const base = path.basename(src);
			return base !== 'node_modules' && base !== 'out' && base !== '.remotion';
		},
	});
};

export const writeServiceConfig = (sandbox: Sandbox, config: Record<string, unknown>) => {
	const dataDir = path.join(sandbox.serviceDir, '.remotion-mcp', 'data');
	fs.mkdirSync(dataDir, {recursive: true});
	fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({defaultDelivery: 'shared', ...config}, null, 2));
};

/** Seeds the managed browser location from the shared test cache (avoids re-downloading). */
export const seedManagedBrowser = (sandbox: Sandbox) => {
	const src = path.join(SHARED_BROWSER_CACHE, `${process.platform}-${process.arch}`);
	if (!fs.existsSync(src)) return false;
	const dest = path.join(sandbox.serviceDir, '.remotion-mcp', 'cache', 'browsers', `${process.platform}-${process.arch}`);
	fs.mkdirSync(path.dirname(dest), {recursive: true});
	fs.cpSync(src, dest, {recursive: true, verbatimSymlinks: true});
	return true;
};

export type RunningServer = {
	url: string;
	port: number;
	proc: ChildProcess;
	output: () => string;
	stop: () => Promise<number | null>;
	kill: (signal?: NodeJS.Signals) => Promise<number | null>;
};

export const startServer = async (
	sandbox: Sandbox,
	{env = {}, expectFailure = false, cwd = sandbox.serviceDir}: {env?: Record<string, string>; expectFailure?: boolean; cwd?: string} = {},
): Promise<RunningServer> => {
	const endpointFile = path.join(cwd, '.remotion-mcp', 'data', 'endpoint.json');
	fs.rmSync(endpointFile, {force: true});
	let out = '';
	const proc = spawn(process.execPath, [SERVER_ENTRY], {
		cwd,
		env: {
			...process.env,
			HOME: sandbox.home,
			npm_config_cache: REAL_NPM_CACHE,
			REMOTION_MCP_TOKEN: TEST_TOKEN,
			REMOTION_MCP_PORT: '0',
			...env,
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	proc.stdout!.on('data', (c) => (out += c));
	proc.stderr!.on('data', (c) => (out += c));
	const exited = new Promise<number | null>((resolve) => proc.on('exit', (code) => resolve(code)));
	const deadline = Date.now() + 30_000;
	let port = 0;
	while (Date.now() < deadline) {
		if (proc.exitCode !== null) break;
		if (fs.existsSync(endpointFile)) {
			port = JSON.parse(fs.readFileSync(endpointFile, 'utf8')).port;
			break;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	if (!port && !expectFailure) {
		proc.kill('SIGKILL');
		throw new Error(`server did not start:\n${out}`);
	}
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		port,
		proc,
		output: () => out,
		stop: async () => {
			if (proc.exitCode === null) proc.kill('SIGTERM');
			return exited;
		},
		kill: async (signal: NodeJS.Signals = 'SIGKILL') => {
			if (proc.exitCode === null) proc.kill(signal);
			return exited;
		},
	};
};

export const connect = async (url: string, token = TEST_TOKEN) => {
	const client = new Client({name: 'remotion-mcp-tests', version: '0.0.0'});
	const transport = new StreamableHTTPClientTransport(new URL(url), {
		requestInit: {headers: {Authorization: `Bearer ${token}`}},
	});
	await client.connect(transport);
	return client;
};

export type ToolResult<T = any> = {isError: boolean; data: T; text: string};

export const call = async <T = any>(client: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult<T>> => {
	const res = await client.callTool({name, arguments: args});
	const text = (res.content as {type: string; text: string}[]).map((c) => c.text).join('\n');
	let data: any = res.structuredContent;
	if (data === undefined) {
		try {
			data = JSON.parse(text);
		} catch {
			data = text;
		}
	}
	return {isError: Boolean(res.isError), data, text};
};

export const waitForJob = async (client: Client, jobId: string, {timeoutMs = 10 * 60_000, until}: {timeoutMs?: number; until?: (job: any) => boolean} = {}) => {
	const deadline = Date.now() + timeoutMs;
	const seen: {status: string; phase: string | null; ratio?: number}[] = [];
	for (;;) {
		const res = await call(client, 'get_render_job', {jobId, maxLogBytes: 1});
		if (res.isError) throw new Error(`get_render_job failed: ${res.text}`);
		const job = res.data;
		const last = seen[seen.length - 1];
		if (!last || last.status !== job.status || last.phase !== job.phase || last.ratio !== job.progress?.ratio) {
			seen.push({status: job.status, phase: job.phase, ratio: job.progress?.ratio});
		}
		if (until ? until(job) : ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(job.status)) {
			return {job, seen};
		}
		if (Date.now() > deadline) throw new Error(`job ${jobId} did not finish: ${JSON.stringify(job)}`);
		await new Promise((r) => setTimeout(r, 300));
	}
};

export const readFullLog = async (client: Client, jobId: string) => {
	let cursor = 0;
	let text = '';
	for (;;) {
		const res = await call(client, 'get_render_job', {jobId, logCursor: cursor, maxLogBytes: 256 * 1024});
		text += res.data.log.text;
		if (!res.data.log.hasMore) return text;
		cursor = res.data.log.nextCursor;
	}
};

export const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Starts a server with a prepared copy of `fixture` as `~/work/project/<name>`. */
export const preparedProject = async ({
	label,
	fixture = 'basic',
	name = 'demo',
	config = {},
}: {
	label: string;
	fixture?: string;
	name?: string;
	config?: Record<string, unknown>;
}) => {
	const sandbox = makeSandbox(label);
	copyFixture(fixture, sandbox.projectAbs(name));
	writeServiceConfig(sandbox, {...testBrowserConfig(), ...config});
	seedManagedBrowser(sandbox);
	const server = await startServer(sandbox);
	const client = await connect(server.url);
	const project = `~/work/project/${name}`;
	const submit = await call(client, 'prepare_project', {project, entry: 'src/index.ts'});
	if (submit.isError) throw new Error(`prepare_project failed: ${submit.text}`);
	const {job} = await waitForJob(client, submit.data.jobId);
	if (job.status !== 'succeeded') throw new Error(`prepare failed: ${JSON.stringify(job.error, null, 2)}\n${await readFullLog(client, job.jobId)}`);
	return {sandbox, server, client, project, prepareJob: job};
};

/** Copies `fixture` to `~/work/project/<name>` and prepares it on an already running server. */
export const prepareAnother = async (client: Client, sandbox: Sandbox, name: string, fixture = 'basic') => {
	copyFixture(fixture, sandbox.projectAbs(name));
	const project = `~/work/project/${name}`;
	const submit = await call(client, 'prepare_project', {project, entry: 'src/index.ts'});
	if (submit.isError) throw new Error(`prepare_project failed: ${submit.text}`);
	const {job} = await waitForJob(client, submit.data.jobId);
	if (job.status !== 'succeeded') throw new Error(`prepare failed: ${JSON.stringify(job.error, null, 2)}`);
	return project;
};

/** Reads the persisted job record (includes internal fields such as the process group). */
export const readJobRecord = (sandbox: Sandbox, jobId: string) =>
	JSON.parse(fs.readFileSync(path.join(sandbox.serviceDir, '.remotion-mcp', 'data', 'state', 'jobs', `${jobId}.json`), 'utf8'));

/** PIDs whose process group is `pgid` (excluding zombies). */
export const groupMembers = (pgid: number) => {
	const out = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], {encoding: 'utf8'});
	return out
		.split('\n')
		.map((l) => l.trim().split(/\s+/))
		.filter((p) => p.length >= 3 && Number(p[1]) === pgid && !p[2].startsWith('Z'))
		.map((p) => Number(p[0]));
};

/** Copies `tests/fixtures/broken/<overlay>/` on top of a project copy. */
export const applyOverlay = (overlay: string, projectDir: string) => {
	fs.cpSync(path.join(FIXTURES, 'broken', overlay), projectDir, {recursive: true});
};
