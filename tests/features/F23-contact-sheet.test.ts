import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {PNG} from 'pngjs';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, preparedProject, sha256, waitForJob} from '../helpers/harness.js';

describe('F23 contact sheets', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	beforeAll(async () => { ctx = await preparedProject({label: 'f23'}); });
	afterAll(async () => { await ctx?.client.close(); await ctx?.server.stop(); });
	const submit = (args: Record<string, unknown>) => call(ctx.client, 'render_contact_sheet', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', ...args});

	it('F23: preserves caller order, labels cells, delivers a decodable sheet and actual browser GPU evidence', async () => {
		const sub = await submit({frames: [45, 10], columns: 2, scale: 0.5, gl: 'swangle', output: 'out/check.png'});
		expect(sub.isError, sub.text).toBe(false);
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		const file = path.join(ctx.sandbox.projectAbs('demo'), 'out/check.png');
		const png = PNG.sync.read(fs.readFileSync(file), {checkCRC: true});
		expect([png.width, png.height]).toEqual([640, 204]);
		const color = (x: number, y: number) => [...png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 3)];
		expect(color(30, 54)).toEqual([0, 0, 255]);
		expect(color(350, 54)).toEqual([255, 0, 0]);
		expect(job.result.cells.map((c: any) => c.frame)).toEqual([45, 10]);
		expect(job.result.gpu).toMatchObject({source: 'render-process', glRequested: 'swangle', acceleration: 'software'});
		expect(job.result.gpu.renderer).toMatch(/SwiftShader/i);
		expect(job.artifact.sha256).toBe(sha256(file));
		const info = await call(ctx.client, 'get_server_info');
		expect(info.data.browser.lastRenderGpu.jobId).toBe(job.jobId);
	});

	it('F23: shared-page rendering preserves the verified PNG for unordered sparse frames', async () => {
		const options = {frames: [45, 3, 10], gl: 'swangle', scale: 0.5, columns: 2};
		const single = await submit({...options, output: 'out/single.png'});
		const reused = await submit({...options, reusePage: true, failFast: true, output: 'out/reused.png'});
		const first = (await waitForJob(ctx.client, single.data.jobId)).job;
		const second = (await waitForJob(ctx.client, reused.data.jobId)).job;
		expect(second.status, JSON.stringify(second.error)).toBe('succeeded');
		expect(second.artifact.sha256).toBe(first.artifact.sha256);
	});

	it('F23: rejects empty, duplicate and excessive requests before queueing', async () => {
		for (const frames of [[], [1, 1], Array.from({length: 25}, (_, i) => i)]) {
			expect((await submit({frames, output: 'out/invalid.png'})).isError).toBe(true);
		}
	});

	it('F23: a broken frame preserves its neighbours and reports the failed frame', async () => {
		const src = path.join(ctx.sandbox.projectAbs('demo'), 'src/Basic.tsx');
		const original = fs.readFileSync(src, 'utf8');
		const inputProps = {title: 'proof'};
		try {
			fs.writeFileSync(src, original.replace('const markerColor', "if (frame === 10) throw Error('broken tenth frame');\n const markerColor"));
			const sub = await submit({frames: [0, 10, 45], reusePage: true, inputProps, timeoutInMilliseconds: 12000, delivery: 'download', output: 'out/check space.png'});
			expect(sub.data.queuePosition).toBeGreaterThan(0);
			const {projectId} = JSON.parse(fs.readFileSync(path.join(ctx.sandbox.serviceDir, '.remotion-mcp/data/state/jobs', sub.data.jobId + '.json'), 'utf8'));
			const url = new URL('/artifacts/' + projectId + '/' + sub.data.jobId + '/out/check%20space.png', ctx.server.url);
			expect((await fetch(url, {method: 'HEAD'})).status).toBe(409);
			expect(await (await fetch(url)).json()).toMatchObject({error: 'ARTIFACT_NOT_READY'});
			expect((await fetch(url + 'x')).status).toBe(404);
			const {job} = await waitForJob(ctx.client, sub.data.jobId);
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			expect(job.result.failedFrames).toEqual([{frame: 10, error: expect.stringContaining('broken tenth frame')}]);
			expect(job.params.inputProps).toEqual(inputProps);
			const summary = (await call(ctx.client, 'get_render_job', {jobId: job.jobId})).data;
			expect(summary.result.partial).toBe(true);
			expect(summary.params.inputProps).toBeUndefined();
			expect(summary.inputPropsSha256).toBe(crypto.createHash('sha256').update(JSON.stringify(inputProps)).digest('hex'));
			const image = PNG.sync.read(Buffer.from(await (await fetch(url)).arrayBuffer()));
			const rgb = (x: number) => [...image.data.subarray((36 * image.width + x) * 4, (36 * image.width + x) * 4 + 3)];
			expect([rgb(10), rgb(170), rgb(330)]).toEqual([[255, 0, 0], [255, 255, 255], [0, 0, 255]]);
			const strict = await submit({frames: [0, 10], failFast: true});
			expect((await waitForJob(ctx.client, strict.data.jobId)).job.status).toBe('failed');
		} finally { fs.writeFileSync(src, original); }
	});

	it('F23: an out-of-range frame fails the whole batch without publishing', async () => {
		const sub = await submit({frames: [0, 60], output: 'out/bad.png'});
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('FRAME_OUT_OF_RANGE');
		expect(fs.existsSync(path.join(ctx.sandbox.projectAbs('demo'), 'out/bad.png'))).toBe(false);
	});
});
