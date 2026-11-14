import fs from 'node:fs';
import path from 'node:path';
import {PNG} from 'pngjs';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, preparedProject, sha256, waitForJob} from '../helpers/harness.js';

const pixel = (png: PNG, x: number, y: number) => {
	const i = (png.width * y + x) * 4;
	return [png.data[i], png.data[i + 1], png.data[i + 2]];
};
const near = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) <= 24);

describe('F11 still preview', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let outDir: string;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f11'});
		outDir = path.join(ctx.sandbox.projectAbs('demo'), 'out');
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	const still = async (args: Record<string, unknown>) => {
		const sub = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', ...args});
		expect(sub.isError, sub.text).toBe(false);
		return (await waitForJob(ctx.client, sub.data.jobId)).job;
	};

	it('F11: renders decodable PNGs with the right size; two frames differ by their visual marker', async () => {
		const early = await still({frame: 10, output: 'out/frame-10.png'});
		const late = await still({frame: 45, output: 'out/frame-45.png'});
		for (const job of [early, late]) {
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			expect(job.artifact.media).toEqual({format: 'png', width: 640, height: 360});
		}
		const a = PNG.sync.read(fs.readFileSync(path.join(outDir, 'frame-10.png')));
		const b = PNG.sync.read(fs.readFileSync(path.join(outDir, 'frame-45.png')));
		expect([a.width, a.height]).toEqual([640, 360]);
		expect(near(pixel(a, 70, 70), [255, 0, 0])).toBe(true);
		expect(near(pixel(b, 70, 70), [0, 0, 255])).toBe(true);
		expect(early.artifact.sha256).toBe(sha256(path.join(outDir, 'frame-10.png')));
		expect(early.artifact.path).toBe('~/work/project/demo/out/frame-10.png');
	});

	it('F11: changing the title prop changes the image', async () => {
		const short = await still({frame: 0, output: 'out/title-short.png', inputProps: {title: 'Hi'}});
		const long = await still({frame: 0, output: 'out/title-long.png', inputProps: {title: 'Hello Remotion MCP'}});
		expect(short.status).toBe('succeeded');
		expect(long.status).toBe('succeeded');
		const s = PNG.sync.read(fs.readFileSync(path.join(outDir, 'title-short.png')));
		const l = PNG.sync.read(fs.readFileSync(path.join(outDir, 'title-long.png')));
		// Green bar is 20 px per character: 40 px vs 360 px wide.
		expect(near(pixel(s, 30, 330), [0, 255, 0])).toBe(true);
		expect(near(pixel(s, 200, 330), [255, 255, 255])).toBe(true);
		expect(near(pixel(l, 200, 330), [0, 255, 0])).toBe(true);
		expect(sha256(path.join(outDir, 'title-short.png'))).not.toBe(sha256(path.join(outDir, 'title-long.png')));
	});

	it('F11: per-call scale and swangle apply to the actual still browser', async () => {
		const job = await still({frame: 45, output: 'out/scaled.png', scale: 0.5, gl: 'swangle'});
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		const png = PNG.sync.read(fs.readFileSync(path.join(outDir, 'scaled.png')), {checkCRC: true});
		expect([png.width, png.height]).toEqual([320, 180]);
		expect(near(pixel(png, 35, 35), [0, 0, 255])).toBe(true);
		expect(job.result.gpu).toMatchObject({source: 'render-process', glRequested: 'swangle', acceleration: 'software'});
		expect(job.result.gpu.renderer).toMatch(/SwiftShader/i);
	});

	it('F11: unknown composition fails and produces no artifact', async () => {
		const job = await still({compositionId: 'DoesNotExist', output: 'out/missing-comp.png'});
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('COMPOSITION_NOT_FOUND');
		expect(job.artifact).toBeNull();
		expect(fs.existsSync(path.join(outDir, 'missing-comp.png'))).toBe(false);
	});

	it('F11: out-of-range frame fails and produces no artifact', async () => {
		const job = await still({frame: 600, output: 'out/out-of-range.png'});
		expect(job.status).toBe('failed');
		expect(job.error.code).toBe('FRAME_OUT_OF_RANGE');
		expect(job.artifact).toBeNull();
		expect(fs.readdirSync(outDir).filter((n) => n.includes('out-of-range'))).toEqual([]);
	});
});
