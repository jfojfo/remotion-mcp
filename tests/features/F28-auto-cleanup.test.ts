import fs from 'node:fs';
import path from 'node:path';
import {create} from 'tar';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ConfigError, ensureStorageLayout, loadConfig, type ResolvedConfig} from '../../src/config.js';
import {Service} from '../../src/service.js';
import {cleanProjectCache} from '../../src/cleanup.js';
import {projectIdFor} from '../../src/paths.js';
import {createHttpServer} from '../../src/http.js';
import {copyFixture, makeSandbox, TEST_TOKEN, writeServiceConfig} from '../helpers/harness.js';

const HOUR = 3600_000;
const T0 = Date.parse('2026-01-01T00:00:00Z');

type Ctx = {config: ResolvedConfig; service: Service; url: string; archive: string; close: () => Promise<void>};
const opened: Ctx[] = [];

/** A started service with HTTP, the clock fixed at `T0`; no Remotion work is run. */
const setup = async (label: string, overrides: {artifacts?: object; uploads?: object; cache?: object} = {}, beforeStart?: (config: ResolvedConfig, service: Service) => void): Promise<Ctx> => {
	vi.useFakeTimers({toFake: ['Date']});
	vi.setSystemTime(T0);
	const sb = makeSandbox(label);
	const config = loadConfig({baseDir: sb.serviceDir, homeDir: sb.home, env: {REMOTION_MCP_TOKEN: TEST_TOKEN}});
	ensureStorageLayout(config.storage);
	Object.assign(config.artifacts, overrides.artifacts);
	Object.assign(config.uploads, overrides.uploads);
	Object.assign(config.cache, overrides.cache);
	const service = new Service(config);
	beforeStart?.(config, service);
	await service.start();
	const server = createHttpServer(service, config);
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
	const directory = path.join(sb.root, 'upload-source');
	copyFixture('basic', directory);
	const archive = path.join(sb.root, 'project.tar.gz');
	await create({file: archive, cwd: directory, gzip: true}, fs.readdirSync(directory));
	const ctx: Ctx = {config, service, url, archive, close: async () => {
		server.closeAllConnections();
		await new Promise<void>(resolve => server.close(() => resolve()));
		await service.stop();
	}};
	opened.push(ctx);
	return ctx;
};

afterEach(async () => {
	for (const ctx of opened.splice(0)) await ctx.close();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const upload = async (ctx: Ctx, name = 'demo') => {
	const res = await fetch(`${ctx.url}/projects?name=${name}`, {method: 'POST', headers: {'Content-Type': 'application/gzip'}, body: fs.readFileSync(ctx.archive)});
	expect(res.status).toBe(201);
	return (await res.json()) as {project: string; projectId: string; projectVersion: string};
};
/** Uploads the fixture with one extra file, i.e. a different revision of the same project name. */
const uploadVariant = async (ctx: Ctx, name = 'demo') => {
	const directory = path.join(path.dirname(ctx.archive), 'variant-source');
	fs.rmSync(directory, {recursive: true, force: true});
	copyFixture('basic', directory);
	fs.writeFileSync(path.join(directory, 'variant.txt'), 'variant');
	const archive = path.join(path.dirname(ctx.archive), 'variant.tar.gz');
	await create({file: archive, cwd: directory, gzip: true}, fs.readdirSync(directory));
	const res = await fetch(`${ctx.url}/projects?name=${name}`, {method: 'POST', headers: {'Content-Type': 'application/gzip'}, body: fs.readFileSync(archive)});
	expect(res.status).toBe(201);
	return (await res.json()) as {project: string; projectId: string; projectVersion: string};
};
const revisionDir = (ctx: Ctx, up: {projectId: string; projectVersion: string}) => path.join(ctx.config.storage.uploadedProjectsDir, up.projectId, up.projectVersion);
const revisionRecord = (ctx: Ctx, up: {projectId: string; projectVersion: string}) => path.join(ctx.config.storage.uploadedProjectsDir, `${up.projectId}.${up.projectVersion}.json`);
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
/** Fake prepared cache: an install marker plus `bytes` of payload. */
const fakeCache = (ctx: Ctx, projectId: string, bytes = 1024) => {
	const ws = path.join(ctx.config.storage.projectsCacheDir, projectId, 'workspaces', 'key');
	fs.mkdirSync(path.join(ws, 'node_modules'), {recursive: true});
	fs.writeFileSync(path.join(ws, '.remotion-mcp-env.json'), '{}');
	fs.writeFileSync(path.join(ws, 'node_modules', 'payload'), Buffer.alloc(bytes));
	return path.join(ctx.config.storage.projectsCacheDir, projectId);
};
const registerProject = (service: Service, projectId: string, lastUsedAt: number) => {
	service.registry.register(projectId, `~/work/project/${projectId}`);
	service.registry.update(projectId, {lastUsedAt: new Date(lastUsedAt).toISOString()});
};
const lockProject = (service: Service, projectId: string) => {
	const locks = (service as unknown as {locks: Map<string, unknown>}).locks;
	locks.set(projectId, {kind: 'operation', id: 'op_test', operation: 'test'});
	return () => locks.delete(projectId);
};

describe('F28 automatic cleanup of uploads, caches and artifacts', () => {
	it('config: defaults, 0 disables retention and cache size, other values validated', () => {
		const sb = makeSandbox('f28-config');
		const load = () => loadConfig({baseDir: sb.serviceDir, homeDir: sb.home, env: {REMOTION_MCP_TOKEN: TEST_TOKEN}});
		const defaults = load();
		expect(defaults.uploads).toEqual({maxStoredBytes: 20 * 1024 ** 3, retentionHours: 168});
		expect(defaults.cache).toEqual({retentionHours: 72, maxBytes: 20 * 1024 ** 3});
		expect(defaults.artifacts.retentionHours).toBe(168);
		writeServiceConfig(sb, {artifacts: {retentionHours: 0}, uploads: {retentionHours: 0}, cache: {retentionHours: 0, maxBytes: 0}});
		const off = load();
		expect([off.artifacts.retentionHours, off.uploads.retentionHours, off.cache.retentionHours, off.cache.maxBytes]).toEqual([0, 0, 0, 0]);
		expect(off.uploads.maxStoredBytes).toBe(20 * 1024 ** 3);
		for (const bad of [{uploads: {maxStoredBytes: 0}}, {artifacts: {maxBytes: 0}}, {cache: {retentionHours: -1}}, {cache: {other: 1}}, {uploads: {retentionHours: 87601}}, {cache: {maxBytes: 1.5}}, {cache: {constructor: 1}}, {uploads: {toString: 1}}]) {
			writeServiceConfig(sb, bad);
			expect(load, JSON.stringify(bad)).toThrow(ConfigError);
		}
	});

	it('artifacts stored with retentionHours 0 carry no expiresAt and are never pruned', async () => {
		const ctx = await setup('f28-artifact', {artifacts: {retentionHours: 0}});
		const source = path.join(ctx.config.storage.baseDir, 'verified');
		fs.writeFileSync(source, 'bytes');
		const artifact = await ctx.service.artifacts.commit({jobId: 'job_keep_abcdef', projectId: 'demo-0123456789ab', output: 'out/a.png', source, media: {format: 'png', width: 1, height: 1}, record: () => {}, beforeCommit: () => {}});
		expect(artifact.expiresAt).toBeUndefined();
		vi.setSystemTime(T0 + 100_000 * HOUR);
		await ctx.service.maintain();
		const lease = await ctx.service.artifacts.open(artifact.downloadPath!);
		expect(await lease.handle.readFile('utf8')).toBe('bytes');
		await lease.handle.close();
		lease.release();
	});

	it('expires an idle revision with its now unusable cache; the stale handle reports PROJECT_EXPIRED until re-uploaded', async () => {
		const ctx = await setup('f28-upload', {cache: {retentionHours: 0}});
		const up = await upload(ctx);
		registerProject(ctx.service, up.projectId, T0);
		const cache = fakeCache(ctx, up.projectId);

		vi.setSystemTime(T0 + 167 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);

		vi.setSystemTime(T0 + 169 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(false);
		expect(readJson(revisionRecord(ctx, up))).toMatchObject({deleteReason: 'expired'});
		expect(fs.existsSync(cache)).toBe(false);
		expect(ctx.service.registry.get(up.projectId)?.lastCleanup).toMatchObject({reason: 'upload_removed'});
		await expect(ctx.service.submit('prepare', {project: up.project, entry: 'src/index.ts'})).rejects.toMatchObject({code: 'PROJECT_EXPIRED'});
		await expect(ctx.service.listCompositions({project: up.project, entry: 'src/index.ts'})).rejects.toMatchObject({code: 'PROJECT_EXPIRED'});
		expect(await ctx.service.uploads.listRevisions(up.project)).toEqual({projectId: up.projectId, revisions: []});

		const again = await upload(ctx);
		expect(again.project).toBe(up.project);
		expect(again).not.toHaveProperty('lastUsedAt');
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
		expect(readJson(revisionRecord(ctx, up))).not.toHaveProperty('deletedAt');
	});

	it('counts idle time from the last use: same-content re-upload and submissions restart it', async () => {
		const ctx = await setup('f28-touch');
		const up = await upload(ctx);
		vi.setSystemTime(T0 + 100 * HOUR);
		await upload(ctx);
		vi.setSystemTime(T0 + 200 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
		vi.setSystemTime(T0 + 269 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(false);
	});

	it('an accepted submission refreshes the idle period and its queued job protects the project', async () => {
		const ctx = await setup('f28-queue');
		// No job ever starts: the submission stays queued and no npm/Remotion work runs.
		ctx.config.maxConcurrentJobs = 0;
		const up = await upload(ctx);
		vi.setSystemTime(T0 + 100 * HOUR);
		const job = await ctx.service.submit('prepare', {project: up.project, entry: 'src/index.ts'});
		expect(job.status).toBe('queued');
		expect(readJson(revisionRecord(ctx, up)).lastUsedAt).toBe(new Date(T0 + 100 * HOUR).toISOString());
		expect(ctx.service.registry.get(up.projectId)?.lastUsedAt).toBe(new Date(T0 + 100 * HOUR).toISOString());
		vi.setSystemTime(T0 + 1000 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
		await ctx.service.cancelJob(job.jobId);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(false);
	});

	it('skips busy projects and gives pre-upgrade records a fresh idle period', async () => {
		const ctx = await setup('f28-busy');
		const up = await upload(ctx);
		const release = lockProject(ctx.service, up.projectId);
		vi.setSystemTime(T0 + 500 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
		release();
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(false);

		const other = await upload(ctx, 'legacy');
		const {lastUsedAt: _drop, ...legacy} = readJson(revisionRecord(ctx, other));
		fs.writeFileSync(revisionRecord(ctx, other), JSON.stringify(legacy));
		vi.setSystemTime(T0 + 5000 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, other))).toBe(true);
		expect(readJson(revisionRecord(ctx, other)).lastUsedAt).toBe(new Date(T0 + 5000 * HOUR).toISOString());
	});

	it('keeps revisions forever with uploads.retentionHours 0', async () => {
		const ctx = await setup('f28-upload-off', {uploads: {retentionHours: 0}});
		const up = await upload(ctx);
		vi.setSystemTime(T0 + 100_000 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
	});

	it('manual deletion is reported as PROJECT_NOT_FOUND, not as expiry', async () => {
		const ctx = await setup('f28-delete');
		const up = await upload(ctx);
		await ctx.service.deleteUpload(up.project);
		expect(readJson(revisionRecord(ctx, up))).toMatchObject({deleteReason: 'deleted'});
		await expect(ctx.service.submit('prepare', {project: up.project, entry: 'src/index.ts'})).rejects.toMatchObject({code: 'PROJECT_NOT_FOUND', message: expect.stringMatching(/deleted/)});
	});

	it('expires idle caches only, never busy or unregistered ones, and records why', async () => {
		const ctx = await setup('f28-cache-ttl', {cache: {maxBytes: 0}});
		registerProject(ctx.service, 'old-0123456789ab', T0);
		registerProject(ctx.service, 'busy-0123456789ab', T0);
		registerProject(ctx.service, 'recent-0123456789ab', T0 + 70 * HOUR);
		const old = fakeCache(ctx, 'old-0123456789ab');
		const busy = fakeCache(ctx, 'busy-0123456789ab');
		const recent = fakeCache(ctx, 'recent-0123456789ab');
		const stray = fakeCache(ctx, 'stray-0123456789ab');
		const release = lockProject(ctx.service, 'busy-0123456789ab');
		vi.setSystemTime(T0 + 73 * HOUR);
		await ctx.service.maintain();
		expect([fs.existsSync(old), fs.existsSync(busy), fs.existsSync(recent), fs.existsSync(stray)]).toEqual([false, true, true, true]);
		expect(ctx.service.registry.get('old-0123456789ab')).toMatchObject({lastPrepared: null, lastCleanup: {status: 'cleaned', reason: 'expired'}});
		release();
		await ctx.service.maintain();
		expect(fs.existsSync(busy)).toBe(false);
	});

	it('evicts least recently used caches above cache.maxBytes at startup', async () => {
		const ctx = await setup('f28-cache-size', {cache: {retentionHours: 0, maxBytes: 3000}}, (_config, service) => {
			const c = {config: _config} as Ctx;
			for (const [id, used] of [['a-0123456789ab', 1], ['b-0123456789ab', 2], ['c-0123456789ab', 3]] as const) {
				registerProject(service, id, T0 - (10 - used) * HOUR);
				fakeCache(c, id, 1200);
			}
		});
		const exists = (id: string) => fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, id));
		expect([exists('a-0123456789ab'), exists('b-0123456789ab'), exists('c-0123456789ab')]).toEqual([false, true, true]);
		expect(ctx.service.registry.get('a-0123456789ab')?.lastCleanup).toMatchObject({reason: 'capacity'});
	});

	it('keeps the most recently used cache even when it alone exceeds cache.maxBytes', async () => {
		const ctx = await setup('f28-cache-big', {cache: {retentionHours: 0, maxBytes: 100}}, (config, service) => {
			registerProject(service, 'big-0123456789ab', T0);
			fakeCache({config} as Ctx, 'big-0123456789ab', 1200);
		});
		expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, 'big-0123456789ab'))).toBe(true);
	});

	it('retries the size limit on later passes when a busy cache was skipped', async () => {
		let release = () => false;
		const ctx = await setup('f28-cache-retry', {cache: {retentionHours: 0, maxBytes: 1500}}, (config, service) => {
			registerProject(service, 'a-0123456789ab', T0 - 2 * HOUR);
			registerProject(service, 'b-0123456789ab', T0 - HOUR);
			fakeCache({config} as Ctx, 'a-0123456789ab', 1200);
			fakeCache({config} as Ctx, 'b-0123456789ab', 1200);
			release = lockProject(service, 'a-0123456789ab');
		});
		const a = path.join(ctx.config.storage.projectsCacheDir, 'a-0123456789ab');
		expect(fs.existsSync(a)).toBe(true);
		release();
		await ctx.service.maintain();
		expect(fs.existsSync(a)).toBe(false);
		expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, 'b-0123456789ab'))).toBe(true);
	});

	it('leaves a cache with leftover tmp/ entries (possible orphan process) to manual cleanup', async () => {
		const ctx = await setup('f28-orphan', {cache: {retentionHours: 1, maxBytes: 0}});
		const project = '~/work/project/orphan';
		const id = projectIdFor(project);
		ctx.service.registry.register(id, project);
		ctx.service.registry.update(id, {lastUsedAt: new Date(T0).toISOString()});
		const cache = fakeCache(ctx, id);
		fs.mkdirSync(path.join(cache, 'tmp', 'job_left_abcdef'), {recursive: true});
		vi.setSystemTime(T0 + 10 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(path.join(cache, 'workspaces', 'key', '.remotion-mcp-env.json'))).toBe(true);
		expect(await ctx.service.cleanupProject({project})).toMatchObject({status: 'cleaned'});
		expect(fs.existsSync(cache)).toBe(false);
	});

	it('keeps every cache tied for most recent use when over the size limit', async () => {
		const ctx = await setup('f28-cache-tie', {cache: {retentionHours: 0, maxBytes: 1000}}, (config, service) => {
			for (const id of ['x-0123456789ab', 'y-0123456789ab']) {
				registerProject(service, id, T0);
				fakeCache({config} as Ctx, id, 1200);
			}
		});
		for (const id of ['x-0123456789ab', 'y-0123456789ab']) expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, id))).toBe(true);
	});

	it('cache cleanup never follows symlinks out of the project cache', async () => {
		const ctx = await setup('f28-symlink', {cache: {retentionHours: 0, maxBytes: 0}});
		const victim = fakeCache(ctx, 'victim-0123456789ab');
		const marker = path.join(victim, 'workspaces', 'key', '.remotion-mcp-env.json');
		const evil = path.join(ctx.config.storage.projectsCacheDir, 'evil-0123456789ab');
		fs.mkdirSync(path.join(evil, 'workspaces'), {recursive: true});
		fs.symlinkSync(path.join(victim, 'workspaces', 'key'), path.join(evil, 'workspaces', 'key'));
		const result = await cleanProjectCache({projectsCacheDir: ctx.config.storage.projectsCacheDir, projectId: 'evil-0123456789ab', displayPrefix: 'x'});
		expect(result.status).toBe('cleaned');
		expect(fs.existsSync(marker)).toBe(true);
		expect(fs.existsSync(evil)).toBe(false);
		fs.rmSync(path.join(victim, 'workspaces'), {recursive: true});
		fs.symlinkSync(path.join(ctx.config.storage.baseDir), path.join(victim, 'workspaces'));
		fs.writeFileSync(path.join(ctx.config.storage.baseDir, '.remotion-mcp-env.json'), '{}');
		fs.mkdirSync(path.join(ctx.config.storage.baseDir, 'k'), {recursive: true});
		fs.writeFileSync(path.join(ctx.config.storage.baseDir, 'k', '.remotion-mcp-env.json'), '{}');
		await cleanProjectCache({projectsCacheDir: ctx.config.storage.projectsCacheDir, projectId: 'victim-0123456789ab', displayPrefix: 'x'});
		expect(fs.existsSync(path.join(ctx.config.storage.baseDir, 'k', '.remotion-mcp-env.json'))).toBe(true);
	});

	it('never deletes another project through a symlinked upload directory', async () => {
		const ctx = await setup('f28-upload-link', {cache: {retentionHours: 0, maxBytes: 0}});
		const a = await upload(ctx, 'a');
		const b = await upload(ctx, 'b');
		const aDir = path.join(ctx.config.storage.uploadedProjectsDir, a.projectId);
		fs.rmSync(aDir, {recursive: true});
		fs.symlinkSync(path.join(ctx.config.storage.uploadedProjectsDir, b.projectId), aDir);
		const release = lockProject(ctx.service, b.projectId);
		vi.setSystemTime(T0 + 170 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, b))).toBe(true);
		expect(readJson(revisionRecord(ctx, a))).not.toHaveProperty('deletedAt');
		await expect(ctx.service.deleteUpload(a.project)).rejects.toMatchObject({code: 'STORAGE_FAILED'});
		expect(fs.existsSync(revisionDir(ctx, b))).toBe(true);
		release();
	});

	it('refuses a cache directory that resolves into data or artifacts', () => {
		const sb = makeSandbox('f28-cache-alias');
		const config = loadConfig({baseDir: sb.serviceDir, homeDir: sb.home, env: {REMOTION_MCP_TOKEN: TEST_TOKEN}});
		ensureStorageLayout(config.storage);
		fs.rmSync(config.storage.projectsCacheDir, {recursive: true});
		fs.symlinkSync(config.storage.uploadedProjectsDir, config.storage.projectsCacheDir);
		expect(() => ensureStorageLayout(config.storage)).toThrow(ConfigError);
		fs.unlinkSync(config.storage.projectsCacheDir);
		fs.symlinkSync(config.storage.runtimeDir, config.storage.projectsCacheDir);
		expect(() => ensureStorageLayout(config.storage)).toThrow(ConfigError);
	});

	it('a job interrupted by a restart restarts the idle period so the caller can retry', async () => {
		const ctx = await setup('f28-recover', {uploads: {retentionHours: 1}, cache: {retentionHours: 1, maxBytes: 0}});
		ctx.config.maxConcurrentJobs = 0;
		const up = await upload(ctx);
		await ctx.service.submit('prepare', {project: up.project, entry: 'src/index.ts'});
		const cache = fakeCache(ctx, up.projectId);
		// Simulated crash: a second service on the same storage finds the job still queued.
		vi.setSystemTime(T0 + 5 * HOUR);
		const next = new Service(ctx.config);
		await next.start();
		try {
			expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
			expect(fs.existsSync(cache)).toBe(true);
			expect(next.registry.get(up.projectId)?.lastUsedAt).toBe(new Date(T0 + 5 * HOUR).toISOString());
		} finally {
			(ctx.service as unknown as {queue: string[]}).queue.splice(0);
			await next.stop();
		}
	});

	it('records upload use even when the project registry cannot be written', async () => {
		const ctx = await setup('f28-touch-fail');
		ctx.config.maxConcurrentJobs = 0;
		const up = await upload(ctx);
		ctx.service.registry.register(up.projectId, up.project);
		vi.setSystemTime(T0 + 100 * HOUR);
		vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		vi.spyOn(ctx.service.registry, 'update').mockImplementation(() => { throw new Error('EACCES'); });
		const job = await ctx.service.submit('prepare', {project: up.project, entry: 'src/index.ts'});
		expect(readJson(revisionRecord(ctx, up)).lastUsedAt).toBe(new Date(T0 + 100 * HOUR).toISOString());
		await ctx.service.cancelJob(job.jobId);
	});

	it('capacity eviction re-reads the caches before each deletion', async () => {
		const ctx = await setup('f28-cache-race', {cache: {retentionHours: 0, maxBytes: 1500}}, (config, service) => {
			for (const [id, used] of [['a-0123456789ab', 3], ['b-0123456789ab', 2], ['c-0123456789ab', 1]] as const) {
				registerProject(service, id, T0 - used * HOUR);
				fakeCache({config} as Ctx, id, 1200);
			}
			const s = service as unknown as {cleanCache: (...args: unknown[]) => Promise<unknown>};
			const original = s.cleanCache.bind(service);
			s.cleanCache = async (...args: unknown[]) => {
				const result = await original(...args);
				// A manual cleanup of the newest cache lands while the oldest is being evicted.
				if (args[0] === 'a-0123456789ab') fs.rmSync(path.join(config.storage.projectsCacheDir, 'c-0123456789ab'), {recursive: true});
				return result;
			};
		});
		expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, 'a-0123456789ab'))).toBe(false);
		expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, 'b-0123456789ab'))).toBe(true);
	});

	it('re-uploading a project restarts its cache idle period too', async () => {
		const ctx = await setup('f28-reupload-cache', {cache: {maxBytes: 0}});
		const up = await upload(ctx);
		registerProject(ctx.service, up.projectId, T0);
		const cache = fakeCache(ctx, up.projectId);
		vi.setSystemTime(T0 + 71 * HOUR);
		await upload(ctx);
		vi.setSystemTime(T0 + 73 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(cache)).toBe(true);
		expect(ctx.service.registry.get(up.projectId)?.lastUsedAt).toBe(new Date(T0 + 71 * HOUR).toISOString());
	});

	it('expired revision records do not count against uploads.maxStoredBytes', async () => {
		const ctx = await setup('f28-tombstone-capacity');
		const up = await upload(ctx);
		const {treeSize} = await import('../../src/fs-utils.js');
		ctx.config.uploads.maxStoredBytes = await treeSize(path.join(ctx.config.storage.uploadedProjectsDir, up.projectId));
		vi.setSystemTime(T0 + 169 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(false);
		await upload(ctx);
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
	});

	it('removes the cache of an expired project on a later pass when the first attempt was lost', async () => {
		const ctx = await setup('f28-reconcile', {cache: {retentionHours: 0, maxBytes: 0}});
		const up = await upload(ctx);
		registerProject(ctx.service, up.projectId, T0);
		const cache = fakeCache(ctx, up.projectId);
		const kept = await upload(ctx, 'kept');
		registerProject(ctx.service, kept.projectId, T0);
		const keptCache = fakeCache(ctx, kept.projectId);
		await ctx.service.deleteUpload(kept.project);
		vi.setSystemTime(T0 + 169 * HOUR);
		// Expiry completed but the process stopped before the cache step.
		expect(await ctx.service.uploads.expire(up.project, T0 + HOUR)).toBe(true);
		expect(fs.existsSync(cache)).toBe(true);
		await ctx.service.maintain();
		expect(fs.existsSync(cache)).toBe(false);
		expect(ctx.service.registry.get(up.projectId)?.lastCleanup).toMatchObject({reason: 'upload_removed'});
		// A manually deleted last revision keeps its cache (documented behavior).
		expect(fs.existsSync(keptCache)).toBe(true);
	});

	it('one unsafe cache does not stop cleanup of the others', async () => {
		const ctx = await setup('f28-isolate', {cache: {maxBytes: 0}});
		vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		registerProject(ctx.service, 'link-0123456789ab', T0);
		registerProject(ctx.service, 'real-0123456789ab', T0 + HOUR);
		const target = path.join(ctx.config.storage.baseDir, 'elsewhere');
		fs.mkdirSync(target);
		fs.writeFileSync(path.join(target, 'keep'), 'x');
		fs.symlinkSync(target, path.join(ctx.config.storage.projectsCacheDir, 'link-0123456789ab'));
		const real = fakeCache(ctx, 'real-0123456789ab');
		vi.setSystemTime(T0 + 100 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(real)).toBe(false);
		expect(fs.existsSync(path.join(target, 'keep'))).toBe(true);
	});

	it('recovery refreshes the exact revision of an interrupted composition query', async () => {
		const ctx = await setup('f28-recover-op', {uploads: {retentionHours: 1}, cache: {retentionHours: 0, maxBytes: 0}});
		const a = await upload(ctx);
		ctx.service.registry.register(a.projectId, a.project);
		const b = await uploadVariant(ctx);
		expect(b.projectId).toBe(a.projectId);
		// The service crashed during list_compositions on revision B.
		fs.writeFileSync(path.join(ctx.config.storage.stateDir, 'operations.json'), JSON.stringify([{opId: 'op_crash_00000000', projectId: b.projectId, project: b.project, operation: 'list_compositions', process: null}]));
		vi.setSystemTime(T0 + 5 * HOUR);
		const next = new Service(ctx.config);
		await next.start();
		try {
			expect(fs.existsSync(revisionDir(ctx, b))).toBe(true);
		} finally {
			await next.stop();
		}
	});

	it('refuses protected state linked below the cache', () => {
		const sb = makeSandbox('f28-nested-alias');
		const config = loadConfig({baseDir: sb.serviceDir, homeDir: sb.home, env: {REMOTION_MCP_TOKEN: TEST_TOKEN}});
		ensureStorageLayout(config.storage);
		const inside = path.join(config.storage.projectsCacheDir, 'x-0123456789ab', 'jobs');
		fs.mkdirSync(inside, {recursive: true});
		fs.rmSync(config.storage.jobsDir, {recursive: true});
		fs.symlinkSync(inside, config.storage.jobsDir);
		expect(() => ensureStorageLayout(config.storage)).toThrow(ConfigError);
	});

	it('a graceful stop that interrupts a queued job restarts the idle period', async () => {
		const ctx = await setup('f28-stop-queued', {uploads: {retentionHours: 1}});
		ctx.config.maxConcurrentJobs = 0;
		const up = await upload(ctx);
		vi.setSystemTime(T0 + HOUR / 2);
		await ctx.service.submit('prepare', {project: up.project, entry: 'src/index.ts'});
		vi.setSystemTime(T0 + 2 * HOUR);
		await ctx.service.stop();
		const next = new Service(ctx.config);
		await next.start();
		try {
			expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
		} finally {
			await next.stop();
		}
	});

	it('an expired handle never resolves through a link to another revision', async () => {
		const ctx = await setup('f28-resolve-link');
		const a = await upload(ctx, 'a');
		const b = await upload(ctx, 'b');
		const release = lockProject(ctx.service, b.projectId);
		vi.setSystemTime(T0 + 169 * HOUR);
		await ctx.service.maintain();
		release();
		expect(readJson(revisionRecord(ctx, a))).toMatchObject({deleteReason: 'expired'});
		const aDir = path.join(ctx.config.storage.uploadedProjectsDir, a.projectId);
		fs.rmSync(aDir, {recursive: true, force: true});
		fs.symlinkSync(path.join(ctx.config.storage.uploadedProjectsDir, b.projectId), aDir);
		await expect(ctx.service.submit('prepare', {project: a.project, entry: 'src/index.ts'})).rejects.toMatchObject({code: 'PROJECT_EXPIRED'});
	});

	it('an empty cache shell does not protect itself at the expense of a prepared cache', async () => {
		const ctx = await setup('f28-empty-shell', {cache: {retentionHours: 0, maxBytes: 100}}, (config, service) => {
			registerProject(service, 'a-0123456789ab', T0 - HOUR);
			fakeCache({config} as Ctx, 'a-0123456789ab', 200);
			registerProject(service, 'b-0123456789ab', T0);
			fs.mkdirSync(path.join(config.storage.projectsCacheDir, 'b-0123456789ab', 'tmp'), {recursive: true});
		});
		expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, 'a-0123456789ab', 'workspaces'))).toBe(true);
	});

	it('capacity eviction re-measures caches used since the size scan', async () => {
		const ctx = await setup('f28-cache-remeasure', {cache: {retentionHours: 0, maxBytes: 1600}}, (config, service) => {
			for (const [id, used] of [['a-0123456789ab', 3], ['b-0123456789ab', 2], ['c-0123456789ab', 1]] as const) {
				registerProject(service, id, T0 - used * HOUR);
				fakeCache({config} as Ctx, id, 500);
			}
			const cTmp = path.join(config.storage.projectsCacheDir, 'c-0123456789ab', 'tmp', 'job_run_abcdef');
			fs.mkdirSync(cTmp, {recursive: true});
			fs.writeFileSync(path.join(cTmp, 'frames'), Buffer.alloc(2000));
			const s = service as unknown as {cleanCache: (...args: unknown[]) => Promise<unknown>};
			const original = s.cleanCache.bind(service);
			s.cleanCache = async (...args: unknown[]) => {
				const result = await original(...args);
				// C's job finishes meanwhile: its tmp/ is removed and its use recorded.
				if (args[0] === 'a-0123456789ab') {
					fs.rmSync(path.dirname(cTmp), {recursive: true});
					service.registry.update('c-0123456789ab', {lastUsedAt: new Date(T0).toISOString()});
				}
				return result;
			};
		});
		expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, 'a-0123456789ab'))).toBe(false);
		expect(fs.existsSync(path.join(ctx.config.storage.projectsCacheDir, 'b-0123456789ab'))).toBe(true);
	});

	it('a prepare finishing during a pass gets its own capacity check right after it', async () => {
		const ctx = await setup('f28-rerun', {cache: {retentionHours: 0, maxBytes: 1}});
		const s = ctx.service as unknown as {enforceCacheCapacity: () => Promise<boolean>; requestMaintenance: () => void; cacheCapacityPending: boolean; maintenanceRunning: Promise<void> | null};
		const original = s.enforceCacheCapacity.bind(ctx.service);
		let calls = 0;
		s.enforceCacheCapacity = async () => {
			calls++;
			const result = await original();
			if (calls === 1) {
				s.cacheCapacityPending = true;
				s.requestMaintenance();
			}
			return result;
		};
		s.cacheCapacityPending = true;
		await ctx.service.maintain();
		await s.maintenanceRunning;
		expect(calls).toBe(2);
	});

	it('a failed tombstone write keeps the revision; leftover trash is swept later', async () => {
		const ctx = await setup('f28-tombstone-fail');
		vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		const up = await upload(ctx);
		vi.setSystemTime(T0 + 169 * HOUR);
		fs.chmodSync(ctx.config.storage.uploadedProjectsDir, 0o555);
		try {
			await ctx.service.maintain();
		} finally {
			fs.chmodSync(ctx.config.storage.uploadedProjectsDir, 0o700);
		}
		expect(fs.existsSync(revisionDir(ctx, up))).toBe(true);
		expect(readJson(revisionRecord(ctx, up))).not.toHaveProperty('deletedAt');
		const trash = path.join(ctx.config.storage.uploadsDir, 'trash-left');
		fs.mkdirSync(trash);
		await ctx.service.maintain();
		expect(fs.existsSync(trash)).toBe(false);
	});

	it('an unreadable upload directory never counts as "all revisions gone"', async () => {
		const ctx = await setup('f28-unreadable', {cache: {retentionHours: 0, maxBytes: 0}});
		const a = await upload(ctx);
		vi.setSystemTime(T0 + 100 * HOUR);
		const b = await uploadVariant(ctx);
		registerProject(ctx.service, a.projectId, T0 + 100 * HOUR);
		const cache = fakeCache(ctx, a.projectId);
		vi.setSystemTime(T0 + 169 * HOUR);
		await ctx.service.maintain();
		expect(readJson(revisionRecord(ctx, a))).toMatchObject({deleteReason: 'expired'});
		const projectDir = path.join(ctx.config.storage.uploadedProjectsDir, a.projectId);
		fs.chmodSync(projectDir, 0o300);
		try {
			await ctx.service.maintain();
		} finally {
			fs.chmodSync(projectDir, 0o700);
		}
		expect(fs.existsSync(cache)).toBe(true);
		expect(fs.existsSync(revisionDir(ctx, b))).toBe(true);
	});

	it('a failed legacy timestamp write does not stop cleanup of other caches', async () => {
		const ctx = await setup('f28-legacy-fail', {cache: {maxBytes: 0}});
		ctx.service.registry.register('legacy-0123456789ab', '~/work/project/legacy');
		fakeCache(ctx, 'legacy-0123456789ab');
		registerProject(ctx.service, 'old-0123456789ab', T0);
		const old = fakeCache(ctx, 'old-0123456789ab');
		const update = ctx.service.registry.update.bind(ctx.service.registry);
		vi.spyOn(ctx.service.registry, 'update').mockImplementation((id, patch) => {
			if (id === 'legacy-0123456789ab') throw new Error('EACCES');
			update(id, patch);
		});
		vi.setSystemTime(T0 + 100 * HOUR);
		await ctx.service.maintain();
		expect(fs.existsSync(old)).toBe(false);
	});

	it('one undeletable artifact does not block other expiries or new deliveries', async () => {
		const ctx = await setup('f28-artifact-isolate', {artifacts: {retentionHours: 1}});
		vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
		const commit = (jobId: string) => {
			const source = path.join(ctx.config.storage.baseDir, `src-${jobId}`);
			fs.writeFileSync(source, 'bytes');
			return ctx.service.artifacts.commit({jobId, projectId: 'demo-0123456789ab', output: 'out/a.png', source, media: {format: 'png', width: 1, height: 1}, record: () => {}, beforeCommit: () => {}});
		};
		await commit('job_first_abcdef');
		await commit('job_second_abcdef');
		const fileOf = (jobId: string) => path.join(ctx.config.storage.artifactsDir, 'demo-0123456789ab', jobId, 'out', 'a.png');
		vi.setSystemTime(T0 + 2 * HOUR);
		const stuck = path.dirname(fileOf('job_first_abcdef'));
		fs.chmodSync(stuck, 0o500);
		try {
			await ctx.service.maintain();
			expect(fs.existsSync(fileOf('job_second_abcdef'))).toBe(false);
			await expect(commit('job_third_abcdef')).resolves.toMatchObject({artifactId: 'job_third_abcdef'});
		} finally {
			fs.chmodSync(stuck, 0o700);
		}
		await ctx.service.maintain();
		expect(fs.existsSync(fileOf('job_first_abcdef'))).toBe(false);
	});

	it('reports the cleanup settings to clients', async () => {
		const ctx = await setup('f28-info');
		const info = await ctx.service.serverInfo() as any;
		expect(info.storage.cache).toMatchObject({retentionHours: 72, maxBytes: 20 * 1024 ** 3});
		expect(info.storage.uploadedProjects).toMatchObject({retentionHours: 168});
		expect(info.fileTransfer.upload.limits.retentionHours).toBe(168);
		expect(info.fileTransfer.upload.revisions).toMatch(/PROJECT_EXPIRED/);
	});
});
