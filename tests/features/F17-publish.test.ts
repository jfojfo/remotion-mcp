import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, preparedProject, sha256, waitForJob} from '../helpers/harness.js';

const isRoot = process.getuid?.() === 0;

describe('F17 safe delivery to the shared directory', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let dir: string;
	let outDir: string;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f17'});
		dir = ctx.sandbox.projectAbs('demo');
		outDir = path.join(dir, 'out');
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	const submit = (output: string, tool = 'submit_render') =>
		call(ctx.client, tool, {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output});
	const leftovers = () => (fs.existsSync(outDir) ? fs.readdirSync(outDir).filter((n) => n.endsWith('.partial')) : []);

	it('F17: the final name only ever appears complete; sha256 and size match the job record', async () => {
		const sub = await submit('out/nested/f17.mp4');
		expect(sub.isError, sub.text).toBe(false);
		const target = path.join(outDir, 'nested', 'f17.mp4');
		const sizes = new Set<number>();
		let done = false;
		const watcher = (async () => {
			while (!done) {
				try {
					sizes.add(fs.statSync(target).size);
				} catch {
					// not there yet
				}
				await new Promise((r) => setImmediate(r));
			}
		})();
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		done = true;
		await watcher;
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect([...sizes]).toEqual([job.artifact.bytes]);
		expect(sha256(target)).toBe(job.artifact.sha256);
		expect(fs.statSync(target).size).toBe(job.artifact.bytes);
		expect(fs.readdirSync(path.join(outDir, 'nested')).filter((n) => n !== 'f17.mp4')).toEqual([]);
	});

	it('F17: an existing output is refused at submission and left untouched', async () => {
		fs.mkdirSync(outDir, {recursive: true});
		fs.writeFileSync(path.join(outDir, 'exists.png'), 'keep me');
		const res = await submit('out/exists.png', 'render_still');
		expect(res.isError).toBe(true);
		expect(res.data.error.code).toBe('OUTPUT_EXISTS');
		expect(fs.readFileSync(path.join(outDir, 'exists.png'), 'utf8')).toBe('keep me');
	});

	it('F17: a file that appears during rendering is never overwritten', async () => {
		const sub = await submit('out/race.mp4');
		await waitForJob(ctx.client, sub.data.jobId, {until: (j) => j.phase === 'render'});
		fs.writeFileSync(path.join(outDir, 'race.mp4'), 'written by someone else');
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('OUTPUT_EXISTS');
		expect(fs.readFileSync(path.join(outDir, 'race.mp4'), 'utf8')).toBe('written by someone else');
		expect(leftovers()).toEqual([]);
	});

	it('F17: two active jobs cannot target the same output', async () => {
		const first = await submit('out/same.mp4');
		const second = await submit('out/same.mp4');
		expect(second.isError).toBe(true);
		expect(second.data.error.code).toBe('OUTPUT_EXISTS');
		expect(second.data.error.details.jobId).toBe(first.data.jobId);
		await call(ctx.client, 'cancel_render_job', {jobId: first.data.jobId});
	});

	it.skipIf(isRoot)('F17: a non-writable output directory → OUTPUT_WRITE_FAILED, no partial file', async () => {
		const ro = path.join(outDir, 'readonly');
		fs.mkdirSync(ro, {recursive: true});
		fs.chmodSync(ro, 0o555);
		try {
			const sub = await submit('out/readonly/f17.png', 'render_still');
			expect(sub.isError, sub.text).toBe(false);
			const {job} = await waitForJob(ctx.client, sub.data.jobId);
			expect(job.status).toBe('failed');
			expect(job.error.code).toBe('OUTPUT_WRITE_FAILED');
			expect(job.error.details.reason).toBe('EACCES');
			expect(fs.readdirSync(ro)).toEqual([]);
		} finally {
			fs.chmodSync(ro, 0o755);
		}
	});

	it('F17: a symlinked output directory is rejected and the link target is not written', async () => {
		const elsewhere = path.join(ctx.sandbox.root, 'elsewhere');
		fs.mkdirSync(elsewhere, {recursive: true});
		fs.symlinkSync(elsewhere, path.join(outDir, 'link'));
		const res = await submit('out/link/f17.png', 'render_still');
		expect(res.isError).toBe(true);
		expect(res.data.error.code).toBe('OUTPUT_PATH_INVALID');

		// Swapped to a symlink after submission: checked again before writing.
		fs.mkdirSync(path.join(outDir, 'swap'));
		const sub = await submit('out/swap/f17.png', 'render_still');
		expect(sub.isError, sub.text).toBe(false);
		await waitForJob(ctx.client, sub.data.jobId, {until: (j) => j.status !== 'queued'});
		fs.rmdirSync(path.join(outDir, 'swap'));
		fs.symlinkSync(elsewhere, path.join(outDir, 'swap'));
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('OUTPUT_PATH_INVALID');
		expect(fs.readdirSync(elsewhere)).toEqual([]);
	});
});
