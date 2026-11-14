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

	it('F23: rejects empty, duplicate and excessive requests before queueing', async () => {
		for (const frames of [[], [1, 1], Array.from({length: 25}, (_, i) => i)]) {
			expect((await submit({frames, output: 'out/invalid.png'})).isError).toBe(true);
		}
	});

	it('F23: an out-of-range frame fails the whole batch without publishing', async () => {
		const sub = await submit({frames: [0, 60], output: 'out/bad.png'});
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('FRAME_OUT_OF_RANGE');
		expect(fs.existsSync(path.join(ctx.sandbox.projectAbs('demo'), 'out/bad.png'))).toBe(false);
	});
});
