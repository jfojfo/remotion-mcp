import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
	call,
	connect,
	groupMembers,
	prepareAnother,
	preparedProject,
	readJobRecord,
	sha256,
	startServer,
	waitForJob,
	type RunningServer,
} from '../helpers/harness.js';

type Client = Awaited<ReturnType<typeof connect>>;

const isRoot = process.getuid?.() === 0;

/** A process of another user (root) whose group this test user cannot signal. */
const foreignProcess = () => {
	if (isRoot) return null;
	const out = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,uid=,stat='], {encoding: 'utf8'});
	for (const line of out.split('\n')) {
		const [pid, pgid, uid, stat] = line.trim().split(/\s+/).map((v, i) => (i < 3 ? Number(v) : v)) as [number, number, number, string];
		if (uid === 0 && pgid > 1 && pid === pgid && stat && !stat.startsWith('Z')) {
			const startedAt = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {encoding: 'utf8'}).trim();
			return {pid, pgid, startedAt};
		}
	}
	return null;
};

describe('F18 restart and recovery', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let server: RunningServer;
	let client: Client;
	let projectB: string;
	const jobsDir = () => path.join(ctx.sandbox.serviceDir, '.remotion-mcp', 'data', 'state', 'jobs');

	const restart = async (how: 'stop' | 'kill') => {
		await client.close().catch(() => undefined);
		if (how === 'stop') await server.stop();
		else await server.kill('SIGKILL');
		server = await startServer(ctx.sandbox);
		client = await connect(server.url);
	};
	const getJob = async (jobId: string) => (await call(client, 'get_render_job', {jobId, maxLogBytes: 1})).data;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f18'});
		server = ctx.server;
		client = ctx.client;
		projectB = await prepareAnother(client, ctx.sandbox, 'b');
	});
	afterAll(async () => {
		await server?.stop();
	});

	it('F18: completed jobs and their artifacts survive a restart', async () => {
		const sub = await call(client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f18-kept.png'});
		const {job} = await waitForJob(client, sub.data.jobId);
		expect(job.status).toBe('succeeded');
		await restart('stop');
		const after = await getJob(job.jobId);
		expect(after.status).toBe('succeeded');
		expect(after.artifact).toEqual(job.artifact);
		expect(sha256(path.join(ctx.sandbox.projectAbs('demo'), 'out', 'f18-kept.png'))).toBe(job.artifact.sha256);
	});

	it('F18: after a crash, queued and running jobs become interrupted and leftover renderers are stopped', async () => {
		const running = (await call(client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f18-crash.mp4'})).data.jobId;
		const queued = (await call(client, 'submit_render', {project: projectB, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f18-queued.mp4'})).data.jobId;
		await waitForJob(client, running, {until: (j) => j.phase === 'render' && (j.progress?.current ?? 0) > 0});
		const {pgid} = readJobRecord(ctx.sandbox, running).process;
		expect(groupMembers(pgid).length).toBeGreaterThan(0);

		await restart('kill');
		expect(groupMembers(pgid)).toEqual([]);
		for (const jobId of [running, queued]) {
			const job = await getJob(jobId);
			expect(job.status).toBe('interrupted');
			expect(job.error.code).toBe('INTERRUPTED');
		}
		// Not resumed automatically.
		await new Promise((r) => setTimeout(r, 3000));
		expect((await getJob(queued)).status).toBe('interrupted');
		expect((await call(client, 'get_server_info')).data.jobs).toEqual({queued: 0, running: 0});
		expect(fs.readdirSync(path.join(ctx.sandbox.projectAbs('demo'), 'out')).filter((n) => n.includes('f18-crash'))).toEqual([]);
		expect(fs.existsSync(path.join(ctx.sandbox.projectAbs('b'), 'out', 'f18-queued.mp4'))).toBe(false);
		// Projects are usable again.
		const comps = await call(client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
		expect(comps.isError, comps.text).toBe(false);
	});

	it('F18: a crash during delivery is resolved by digest: matching file → succeeded, otherwise interrupted', async () => {
		const sub = await call(client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f18-base.png'});
		const {job: base} = await waitForJob(client, sub.data.jobId);
		expect(base.status).toBe('succeeded');
		await client.close();
		await server.stop();

		const outDir = path.join(ctx.sandbox.projectAbs('demo'), 'out');
		const baseRecord = readJobRecord(ctx.sandbox, base.jobId);
		const craft = (name: string, content: Buffer | null, seq: number, overwrite = false) => {
			const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
			const output = `out/${name}`;
			const partial = `out/.${name}.${jobId}.partial`;
			fs.writeFileSync(path.join(ctx.sandbox.projectAbs('demo'), partial), fs.readFileSync(path.join(outDir, 'f18-base.png')));
			if (content) fs.writeFileSync(path.join(outDir, name), content);
			const rec = {
				...baseRecord,
				jobId,
				seq,
				status: 'running',
				phase: 'publish',
				params: {...baseRecord.params, output, overwrite},
				finishedAt: null,
				artifact: null,
				process: null,
				error: null,
				publishing: {output, partial, overwrite, sha256: base.artifact.sha256, bytes: base.artifact.bytes, media: base.artifact.media, startedAt: new Date().toISOString()},
			};
			fs.writeFileSync(path.join(jobsDir(), `${jobId}.json`), JSON.stringify(rec));
			return {jobId, partial};
		};
		const good = craft('f18-delivered.png', fs.readFileSync(path.join(outDir, 'f18-base.png')), baseRecord.seq + 1);
		const bad = craft('f18-corrupt.png', Buffer.from('not the verified artifact'), baseRecord.seq + 2);
		const missing = craft('f18-missing.png', null, baseRecord.seq + 3);
		const replaced = craft('f18-replaced.png', fs.readFileSync(path.join(outDir, 'f18-base.png')), baseRecord.seq + 4, true);
		const retained = craft('f18-retained.png', Buffer.from('original artifact remains'), baseRecord.seq + 5, true);

		server = await startServer(ctx.sandbox);
		client = await connect(server.url);
		const okJob = await getJob(good.jobId);
		expect(okJob.status).toBe('succeeded');
		expect(okJob.artifact).toMatchObject({output: 'out/f18-delivered.png', sha256: base.artifact.sha256, bytes: base.artifact.bytes});
		expect((await getJob(replaced.jobId)).status).toBe('succeeded');
		for (const j of [bad, missing, retained]) {
			const job = await getJob(j.jobId);
			expect(job.status).toBe('interrupted');
			expect(job.artifact).toBeNull();
		}
		for (const j of [good, bad, missing, replaced, retained]) {
			expect(fs.existsSync(path.join(ctx.sandbox.projectAbs('demo'), j.partial))).toBe(false);
		}
		expect(fs.readFileSync(path.join(outDir, 'f18-corrupt.png'), 'utf8')).toBe('not the verified artifact');
		expect(fs.readFileSync(path.join(outDir, 'f18-retained.png'), 'utf8')).toBe('original artifact remains');
	});

	const foreign = foreignProcess();
	it.skipIf(!foreign)('F18: if a leftover process cannot be confirmed stopped, the project stays busy and the issue is reported', async () => {
		const sub = await call(client, 'render_still', {project: projectB, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f18-b.png'});
		const {job: base} = await waitForJob(client, sub.data.jobId);
		await client.close();
		await server.stop();
		const rec = readJobRecord(ctx.sandbox, base.jobId);
		const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
		fs.writeFileSync(
			path.join(jobsDir(), `${jobId}.json`),
			JSON.stringify({
				...rec,
				jobId,
				seq: rec.seq + 100,
				status: 'running',
				phase: 'render',
				params: {...rec.params, output: 'out/f18-blocked.png'},
				finishedAt: null,
				artifact: null,
				error: null,
				publishing: null,
				process: {pid: foreign!.pid, pgid: foreign!.pgid, startedAt: foreign!.startedAt, label: 'remotion still'},
			}),
		);
		server = await startServer(ctx.sandbox);
		client = await connect(server.url);
		const job = await getJob(jobId);
		expect(job.status).toBe('interrupted');
		expect(job.error.details.projectBusyUntilProcessExits).toBe(true);
		const info = await call(client, 'get_server_info');
		expect(info.data.recoveryIssues).toEqual([expect.objectContaining({jobId, project: projectB})]);
		const comps = await call(client, 'list_compositions', {project: projectB, entry: 'src/index.ts'});
		expect(comps.data.error.code).toBe('PROJECT_BUSY');
		expect(comps.data.error.details.operation).toBe('recovery');
		const cleanup = await call(client, 'cleanup_project', {project: projectB});
		expect(cleanup.data.error.code).toBe('PROJECT_BUSY');
		// The other project is unaffected.
		const other = await call(client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
		expect(other.isError, other.text).toBe(false);
		expect(groupMembers(foreign!.pgid).length).toBeGreaterThan(0);
	});
});
