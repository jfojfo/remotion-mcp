import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {environmentKeyFor, MARKER_FILE, type EnvironmentDescriptor} from '../../src/workspace.js';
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

const prepare = async (url: string, project = '~/work/project/demo') => {
	const client = await connect(url);
	const sub = await call(client, 'prepare_project', {project, entry: 'src/index.ts'});
	const {job} = await waitForJob(client, sub.data.jobId);
	const log = await readFullLog(client, job.jobId);
	await client.close();
	return {job, log};
};

describe('F08 dependency reuse', () => {
	let sb: Sandbox;
	let server: RunningServer;
	const wsRoot = () => {
		const projects = path.join(sb.serviceDir, '.remotion-mcp', 'cache', 'projects');
		const [id] = fs.readdirSync(projects);
		return path.join(projects, id, 'workspaces');
	};

	beforeAll(async () => {
		sb = makeSandbox('f08');
		copyFixture('basic', sb.projectAbs('demo'));
		writeServiceConfig(sb, testBrowserConfig());
		seedManagedBrowser(sb);
		server = await startServer(sb);
	});
	afterAll(async () => {
		await server?.stop();
	});

	it('F08: same manifest, lock and runtime → second prepare reuses dependencies without npm', async () => {
		const first = await prepare(server.url);
		expect(first.job.status, JSON.stringify(first.job.error)).toBe('succeeded');
		expect(first.job.result.dependenciesReused).toBe(false);
		const [key] = fs.readdirSync(wsRoot());
		const lockMarker = path.join(wsRoot(), key, 'node_modules', '.package-lock.json');
		const mtime = fs.statSync(lockMarker).mtimeMs;

		const second = await prepare(server.url);
		expect(second.job.status).toBe('succeeded');
		expect(second.job.result.dependenciesReused).toBe(true);
		expect(second.job.result.environmentKey).toBe(first.job.result.environmentKey);
		expect(second.log).toMatch(/Reusing installed dependencies/);
		expect(second.log).not.toMatch(/npm ci|added \d+ packages/);
		expect(fs.statSync(lockMarker).mtimeMs).toBe(mtime);
	});

	it('F08: editing only TSX still reuses dependencies (sources update separately)', async () => {
		const root = path.join(sb.projectAbs('demo'), 'src', 'Root.tsx');
		fs.appendFileSync(root, '\n// edited TSX only\n');
		const {job} = await prepare(server.url);
		expect(job.status).toBe('succeeded');
		expect(job.result.dependenciesReused).toBe(true);
		const [key] = fs.readdirSync(wsRoot());
		expect(fs.readFileSync(path.join(wsRoot(), key, 'src', 'Root.tsx'), 'utf8')).toContain('edited TSX only');
	});

	it('F08: changing the lock file creates a new environment instead of reusing the old one', async () => {
		const lock = path.join(sb.projectAbs('demo'), 'package-lock.json');
		fs.writeFileSync(lock, fs.readFileSync(lock, 'utf8').trimEnd() + '\n\n');
		const {job, log} = await prepare(server.url);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.result.dependenciesReused).toBe(false);
		expect(log).toMatch(/Installing dependencies with npm ci/);
		expect(fs.readdirSync(wsRoot()).length).toBe(2);
	});

	it('F08: runtime identity (OS, arch, Node ABI, npm) is part of the environment key', () => {
		const base: EnvironmentDescriptor = {
			manifestDigest: 'm',
			lockDigest: 'l',
			platform: 'darwin',
			arch: 'arm64',
			osMajor: '24',
			nodeAbi: '137',
			npmVersion: '11.0.0',
		};
		const key = environmentKeyFor(base);
		for (const field of ['platform', 'arch', 'osMajor', 'nodeAbi', 'npmVersion', 'lockDigest', 'manifestDigest'] as const) {
			expect(environmentKeyFor({...base, [field]: 'other'}), field).not.toBe(key);
		}
	});

	it('F08: an interrupted install is never treated as a completed cache', async () => {
		const pkgPath = path.join(sb.projectAbs('demo'), 'package.json');
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
		pkg.description = `${pkg.description} (changed)`;
		fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
		const client = await connect(server.url);
		const sub = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
		await waitForJob(client, sub.data.jobId, {until: (j) => j.phase === 'install' && j.progress?.step === 'npm ci'});
		await new Promise((r) => setTimeout(r, 1500));
		const cancel = await call(client, 'cancel_render_job', {jobId: sub.data.jobId});
		expect(cancel.data.accepted).toBe(true);
		expect(cancel.data.status).toBe('cancelled');
		const interrupted = fs.readdirSync(wsRoot()).map((k) => path.join(wsRoot(), k)).filter((d) => !fs.existsSync(path.join(d, MARKER_FILE)));
		expect(interrupted.length).toBe(1);

		const again = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
		const {job} = await waitForJob(client, again.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.result.dependenciesReused).toBe(false);
		expect(fs.existsSync(path.join(interrupted[0], MARKER_FILE))).toBe(true);
		await client.close();
	});
});
