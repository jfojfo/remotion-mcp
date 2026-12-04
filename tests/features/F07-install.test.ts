import {execFile} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {promisify} from 'node:util';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
	call,
	connect,
	copyFixture,
	makeSandbox,
	readFullLog,
	seedManagedBrowser,
	startServer,
	testBrowserConfig,
	waitForJob,
	writeServiceConfig,
	type RunningServer,
	type Sandbox,
} from '../helpers/harness.js';

// Async on purpose: blocking the test process would stall pooled HTTP connections.
const run = promisify(execFile);

const treeDigest = (dir: string) => {
	const h = crypto.createHash('sha256');
	for (const rel of fs.readdirSync(dir, {recursive: true}).map(String).sort()) {
		const abs = path.join(dir, rel);
		const st = fs.lstatSync(abs);
		h.update(`${rel}|${st.size}|${st.mtimeMs}\n`);
	}
	return h.digest('hex');
};

const workspaces = (sb: Sandbox) => {
	const projects = path.join(sb.serviceDir, '.remotion-mcp', 'cache', 'projects');
	return fs.readdirSync(projects).flatMap((id) => {
		const ws = path.join(projects, id, 'workspaces');
		return fs.existsSync(ws) ? fs.readdirSync(ws).map((k) => path.join(ws, k)) : [];
	});
};

describe('F07 Mac dependency installation', () => {
	let sb: Sandbox;
	let server: RunningServer;

	beforeAll(async () => {
		sb = makeSandbox('f07');
		copyFixture('basic', sb.projectAbs('demo'));
		copyFixture('extra-import', sb.projectAbs('extra'));
		writeServiceConfig(sb, testBrowserConfig());
		seedManagedBrowser(sb);
		server = await startServer(sb);
	});
	afterAll(async () => {
		await server?.stop();
	});

	it('F07: npm ci installs the locked Remotion packages in the Mac workspace; the shared project is untouched', async () => {
		const client = await connect(server.url);
		const before = treeDigest(sb.projectAbs('demo'));
		const sub = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
		const {job} = await waitForJob(client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.result.dependenciesReused).toBe(false);
		expect(job.result.versions).toMatchObject({remotion: '4.0.541', cli: '4.0.541', react: '19.2.0', reactDom: '19.2.0'});
		expect(job.result.runtime).toMatchObject({platform: process.platform, arch: process.arch, nodeAbi: process.versions.modules});
		const log = await readFullLog(client, job.jobId);
		expect(log).toMatch(/Installing dependencies with npm ci/);
		expect(log).toMatch(/ffprobe version/);
		// Platform binary for *this* machine was installed in the workspace.
		const [ws] = workspaces(sb);
		const compositors = fs.readdirSync(path.join(ws, 'node_modules', '@remotion')).filter((n) => n.startsWith('compositor-'));
		expect(compositors.length).toBeGreaterThan(0);
		expect(compositors.every((n) => n.includes(process.platform === 'darwin' ? 'darwin' : 'linux'))).toBe(true);
		expect(treeDigest(sb.projectAbs('demo'))).toBe(before);
		expect(fs.existsSync(path.join(sb.projectAbs('demo'), 'node_modules'))).toBe(false);
		await client.close();
	});

	it('F07: a project with an extra npm import installs and reports the extension package version', async () => {
		const client = await connect(server.url);
		const sub = await call(client, 'prepare_project', {project: '~/work/project/extra', entry: 'src/index.ts'});
		const {job} = await waitForJob(client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.result.versions.remotionPackages['@remotion/shapes']).toBe('4.0.541');
		expect(job.warnings).toEqual([]);
		const comps = await call(client, 'list_compositions', {project: '~/work/project/extra', entry: 'src/index.ts'});
		expect(comps.isError, comps.text).toBe(false);
		expect(comps.data.compositions.map((c: {id: string}) => c.id)).toContain('Shapes');
		await client.close();
	});

	it('F07: missing tsconfig for a TypeScript config reports the CLI configuration error', async () => {
		const dir = sb.projectAbs('missing-tsconfig');
		copyFixture('basic', dir);
		fs.unlinkSync(path.join(dir, 'tsconfig.json'));
		fs.writeFileSync(path.join(dir, 'remotion.config.ts'), 'export {};');
		const client = await connect(server.url);
		try {
			const sub = await call(client, 'prepare_project', {project: '~/work/project/missing-tsconfig'});
			const {job} = await waitForJob(client, sub.data.jobId);
			expect(job.error?.code, JSON.stringify(job.error)).toBe('PROJECT_CONFIG_INVALID');
			expect(job.error.details.diagnostics.join(' ')).toContain('tsconfig.json');
		} finally { await client.close(); }
	});

	it('F07: missing lock file → PROJECT_LOCK_REQUIRED, environment not ready', async () => {
		copyFixture('basic', sb.projectAbs('nolock'));
		fs.rmSync(path.join(sb.projectAbs('nolock'), 'package-lock.json'));
		const client = await connect(server.url);
		const sub = await call(client, 'prepare_project', {project: '~/work/project/nolock', entry: 'src/index.ts'});
		const {job} = await waitForJob(client, sub.data.jobId);
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('PROJECT_LOCK_REQUIRED');
		const comps = await call(client, 'list_compositions', {project: '~/work/project/nolock', entry: 'src/index.ts'});
		expect(comps.data.error.code).toBe('PROJECT_LOCK_REQUIRED');
		await client.close();
	});

	it('F07: lock file out of sync → install failure (lock_mismatch), not ready', async () => {
		copyFixture('basic', sb.projectAbs('mismatch'));
		const pkgPath = path.join(sb.projectAbs('mismatch'), 'package.json');
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
		pkg.dependencies['left-pad'] = '1.3.0';
		fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
		const client = await connect(server.url);
		const sub = await call(client, 'prepare_project', {project: '~/work/project/mismatch', entry: 'src/index.ts'});
		const {job} = await waitForJob(client, sub.data.jobId);
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('DEPENDENCY_INSTALL_FAILED');
		expect(job.error.details.reason).toBe('lock_mismatch');
		const comps = await call(client, 'list_compositions', {project: '~/work/project/mismatch', entry: 'src/index.ts'});
		expect(comps.data.error.code).toBe('PROJECT_NOT_READY');
		await client.close();
	});

	it('F07: dependency that does not support this platform → platform_unsupported, never forced', async () => {
		const dir = sb.projectAbs('platform');
		copyFixture('basic', dir);
		const vendor = path.join(dir, 'vendor');
		fs.mkdirSync(path.join(vendor, 'otheros'), {recursive: true});
		const otherOs = process.platform === 'win32' ? 'linux' : 'win32';
		fs.writeFileSync(path.join(vendor, 'otheros', 'package.json'), JSON.stringify({name: 'otheros', version: '1.0.0', os: [otherOs]}));
		await run('npm', ['pack', './otheros'], {cwd: vendor});
		fs.rmSync(path.join(vendor, 'otheros'), {recursive: true});
		const pkgPath = path.join(dir, 'package.json');
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
		pkg.dependencies.otheros = 'file:vendor/otheros-1.0.0.tgz';
		fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
		// Simulates a lock produced elsewhere that this platform cannot install.
		await run('npm', ['install', '--package-lock-only', '--force', '--no-audit', '--no-fund'], {cwd: dir});
		const client = await connect(server.url);
		const sub = await call(client, 'prepare_project', {project: '~/work/project/platform', entry: 'src/index.ts'});
		const {job} = await waitForJob(client, sub.data.jobId);
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('DEPENDENCY_INSTALL_FAILED');
		expect(job.error.details.reason).toBe('platform_unsupported');
		const log = await readFullLog(client, job.jobId);
		expect(log).not.toMatch(/--force/);
		await client.close();
	});

	it('F07: network unavailable → install failure (network), not ready', async () => {
		const nsb = makeSandbox('f07-offline');
		copyFixture('basic', nsb.projectAbs('demo'));
		writeServiceConfig(nsb, testBrowserConfig());
		const emptyCache = path.join(nsb.root, 'empty-npm-cache');
		fs.mkdirSync(emptyCache);
		const offline = await startServer(nsb, {
			// Lock files pin registry URLs, so cut the network with an unreachable proxy.
			env: {
				npm_config_cache: emptyCache,
				npm_config_proxy: 'http://127.0.0.1:9/',
				npm_config_https_proxy: 'http://127.0.0.1:9/',
				npm_config_fetch_retries: '0',
				npm_config_fetch_timeout: '5000',
			},
		});
		try {
			const client = await connect(offline.url);
			const sub = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
			const {job} = await waitForJob(client, sub.data.jobId);
			expect(job.status).toBe('failed');
			expect(job.error.code).toBe('DEPENDENCY_INSTALL_FAILED');
			expect(job.error.details.reason).toBe('network');
			await client.close();
		} finally {
			await offline.stop();
		}
	});

	it('F07: the global Remotion CLI is never invoked', async () => {
		const fakeBin = path.join(sb.root, 'fake-global-bin');
		const marker = path.join(sb.root, 'GLOBAL-REMOTION-CALLED');
		fs.mkdirSync(fakeBin, {recursive: true});
		fs.writeFileSync(path.join(fakeBin, 'remotion'), `#!/bin/sh\necho "$@" >> "${marker}"\nexit 1\n`, {mode: 0o755});
		const gsb = makeSandbox('f07-global');
		copyFixture('basic', gsb.projectAbs('demo'));
		writeServiceConfig(gsb, testBrowserConfig());
		seedManagedBrowser(gsb);
		const g = await startServer(gsb, {env: {PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`}});
		try {
			const client = await connect(g.url);
			const sub = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
			const {job} = await waitForJob(client, sub.data.jobId);
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			expect(fs.existsSync(marker)).toBe(false);
			await client.close();
		} finally {
			await g.stop();
		}
	});
});
