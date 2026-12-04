import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {PNG} from 'pngjs';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {
	call,
	connect,
	copyFixture,
	makeSandbox,
	preparedProject,
	seedManagedBrowser,
	startServer,
	testBrowserConfig,
	waitForJob,
	writeServiceConfig,
} from '../helpers/harness.js';

/** Independent check with an ffprobe that is not the project's own. */
const systemFfprobe = (() => {
	try {
		return execFileSync('sh', ['-c', 'command -v ffprobe'], {encoding: 'utf8'}).trim() || null;
	} catch {
		return null;
	}
})();
const systemFfmpeg = (() => {
	try { return execFileSync('sh', ['-c', 'command -v ffmpeg'], {encoding: 'utf8'}).trim() || null; }
	catch { return null; }
})();

describe('F16 MP4 rendering with the project-local CLI', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f16'});
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	it('F16: produces an H.264 MP4 with 60 frames, 640x360, 30 fps, ~2 s and an AAC track', async () => {
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f16.mp4'});
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		const media = job.artifact.media;
		expect(media).toMatchObject({format: 'mp4', videoCodec: 'h264', width: 640, height: 360, fps: 30, frames: 60, audioCodec: 'aac'});
		expect(Math.abs(media.durationInSeconds - 2)).toBeLessThanOrEqual(1 / 30);
		expect(job.artifact.path).toBe('~/work/project/demo/out/f16.mp4');
	});

	it('F16: renders the requested audio range as a downloadable PCM WAV', async () => {
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic',
			codec: 'wav', frameRange: [15, 44], delivery: 'download'});
		expect(sub.isError, sub.text).toBe(false);
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.artifact).toMatchObject({output: 'out/audio.wav', mimeType: 'audio/wav', media: {format: 'wav', audioCodec: expect.stringMatching(/^pcm_/)}});
		expect(job.artifact.media.durationInSeconds).toBeCloseTo(1, 2);
		const res = await fetch(new URL(job.artifact.downloadPath, ctx.server.url));
		expect(res.headers.get('content-type')).toBe('audio/wav');
		expect(Buffer.from(await res.arrayBuffer()).subarray(8, 12).toString()).toBe('WAVE');
	});

	it.skipIf(!systemFfprobe)('F16: an independent ffprobe agrees on the published file', () => {
		const file = path.join(ctx.sandbox.projectAbs('demo'), 'out', 'f16.mp4');
		const out = execFileSync(
			systemFfprobe!,
			['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,nb_read_frames:format=format_name,duration', '-of', 'json', file],
			{encoding: 'utf8'},
		);
		const probe = JSON.parse(out);
		const video = probe.streams.find((s: any) => s.codec_type === 'video');
		const audio = probe.streams.find((s: any) => s.codec_type === 'audio');
		expect(video).toMatchObject({codec_name: 'h264', width: 640, height: 360, r_frame_rate: '30/1', nb_read_frames: '60'});
		expect(audio.codec_name).toBe('aac');
		expect(probe.format.format_name).toContain('mp4');
		expect(Math.abs(Number(probe.format.duration) - 2)).toBeLessThanOrEqual(0.05);
	});

	it.skipIf(!systemFfmpeg)('F16: frameRange retains original frame positions and crops the corresponding audio, with scale and pixel format applied', async () => {
		const toneFile = path.join(ctx.sandbox.projectAbs('demo'), 'public/tone.wav');
		const original = fs.readFileSync(toneFile);
		const samples = 48000 * 2;
		const wav = Buffer.alloc(44 + samples * 2);
		wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
		wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
		wav.writeUInt32LE(48000, 24); wav.writeUInt32LE(96000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
		wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
		for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * (i < 48000 ? 440 : 880) * i / 48000)), 44 + i * 2);
		fs.writeFileSync(toneFile, wav);
		try {
			const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', frameRange: [35, 44], scale: 0.5, crf: 30, maxRate: '2M', bufferSize: '4M', pixelFormat: 'yuv420p', colorSpace: 'bt709', imageFormat: 'png', gl: 'swangle', output: 'out/partial.mp4'});
			const {job} = await waitForJob(ctx.client, sub.data.jobId);
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			expect(job.artifact.media).toMatchObject({frames: 10, width: 320, height: 180, pixelFormat: 'yuv420p', colorRange: 'tv', colorSpace: 'bt709', fps: 30, audioCodec: 'aac'});
			expect(job.artifact.media.durationInSeconds).toBeCloseTo(10 / 30, 2);
			const file = path.join(ctx.sandbox.projectAbs('demo'), 'out/partial.mp4');
			const png = PNG.sync.read(execFileSync(systemFfmpeg!, ['-v', 'error', '-i', file, '-frames:v', '1', '-c:v', 'png', '-f', 'image2pipe', '-']));
			const index = (35 * png.width + 35) * 4;
			expect(png.data[index + 2]).toBeGreaterThan(230);
			expect(png.data[index]).toBeLessThan(25);
			const audio = execFileSync(systemFfmpeg!, ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 'f32le', '-']);
			let crossings = 0;
			const start = 2048;
			const end = Math.min(audio.length / 4 - 2048, 14000);
			for (let i = start + 1; i < end; i++) if (audio.readFloatLE((i - 1) * 4) <= 0 && audio.readFloatLE(i * 4) > 0) crossings++;
			expect(crossings * 48000 / (end - start)).toBeGreaterThan(800);
			expect(crossings * 48000 / (end - start)).toBeLessThan(960);
		} finally { fs.writeFileSync(toneFile, original); }
	});

	it('F16: ProRes produces a fully decoded MOV with the requested profile and pixel format', async () => {
		const config = path.join(ctx.sandbox.projectAbs('demo'), 'remotion.config.ts');
		fs.writeFileSync(config, "import {Config} from '@remotion/cli/config';\nConfig.setProResProfile('proxy');\n");
		try {
			const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', codec: 'prores', proResProfile: 'hq', frameRange: [0, 5], scale: 0.5, output: 'out/master.mov'});
			expect(sub.isError, sub.text).toBe(false);
			const {job} = await waitForJob(ctx.client, sub.data.jobId);
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			expect(job.artifact.media).toMatchObject({format: 'mov', videoCodec: 'prores', pixelFormat: 'yuv422p10le', frames: 6, width: 320, height: 180, proResProfile: 'hq', majorBrand: 'qt  '});
			const configured = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', codec: 'prores', frameRange: [0, 5], scale: 0.5, output: 'out/configured.mov'});
			const configuredJob = (await waitForJob(ctx.client, configured.data.jobId)).job;
			expect(configuredJob.status, JSON.stringify(configuredJob.error)).toBe('succeeded');
			expect(configuredJob.artifact.media.proResProfile).toBe('proxy');
		} finally { fs.unlinkSync(config); }
	});

	it('F16: per-call quality overrides config; defaults continue using project config', async () => {
		const config = path.join(ctx.sandbox.projectAbs('demo'), 'remotion.config.ts');
		fs.writeFileSync(config, "import {Config} from '@remotion/cli/config';\nConfig.setCrf(12);\nConfig.setScale(0.5);\nConfig.setPixelFormat('yuv420p');\n");
		try {
			const render = async (args: Record<string, unknown>) => {
				const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', frameRange: [25, 34], ...args});
				const {job} = await waitForJob(ctx.client, sub.data.jobId);
				expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
				return job;
			};
			const configured = await render({output: 'out/config.mp4'});
			const requested = await render({output: 'out/request.mp4', crf: 42, scale: 0.25});
			expect(configured.artifact.media.width).toBe(320);
			expect(requested.artifact.media.width).toBe(160);
			const quality = await render({output: 'out/quality.mp4', crf: 12, scale: 0.25});
			expect(quality.artifact.bytes).toBeGreaterThan(requested.artifact.bytes);
		} finally { fs.unlinkSync(config); }
	});

	it('F16: incompatible options fail before rendering, dynamic range bounds use actual metadata', async () => {
		for (const options of [{codec: 'wav', crf: 18}, {frameRange: [10, 2]}, {codec: 'prores', crf: 20}, {crf: 20, videoBitrate: '2M'}, {codec: 'prores', pixelFormat: 'yuv420p'}, {crf: 20, hardwareAcceleration: 'required'}]) {
			const res = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/invalid.mp4', ...options});
			expect(res.isError).toBe(true);
			expect(res.data.error.code).toBe('INVALID_ARGUMENT');
		}
		const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Dynamic', inputProps: {seconds: 2}, frameRange: [50, 59], output: 'out/dynamic-range.mp4'});
		const {job} = await waitForJob(ctx.client, sub.data.jobId);
		expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
		expect(job.artifact.media.frames).toBe(10);
		const invalid = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Dynamic', inputProps: {seconds: 1}, frameRange: [50, 59], output: 'out/dynamic-bad.mp4'});
		const failed = (await waitForJob(ctx.client, invalid.data.jobId)).job;
		expect(failed.error.code).toBe('FRAME_OUT_OF_RANGE');
	});

	it('F16: a global Remotion CLI is only reported for diagnostics and never used', async () => {
		const sb = makeSandbox('f16-global');
		copyFixture('basic', sb.projectAbs('demo'));
		writeServiceConfig(sb, testBrowserConfig());
		seedManagedBrowser(sb);
		const fakeBin = path.join(sb.root, 'fake-bin');
		const marker = path.join(sb.root, 'global-calls.txt');
		fs.mkdirSync(fakeBin);
		fs.writeFileSync(path.join(fakeBin, 'remotion'), `#!/bin/sh\necho "$@" >> "${marker}"\necho "@remotion/cli 4.0.1"\n`, {mode: 0o755});
		const server = await startServer(sb, {env: {PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`}});
		try {
			const client = await connect(server.url);
			const info = await call(client, 'get_server_info');
			expect(info.data.toolchain.globalRemotionCli).toMatchObject({status: 'available', version: '4.0.1', diagnosticOnly: true, usedForRendering: false});
			expect(info.data.toolchain.projectRenderCli.source).toBe('project-local');
			const prep = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
			expect((await waitForJob(client, prep.data.jobId)).job.status).toBe('succeeded');
			const still = await call(client, 'render_still', {project: '~/work/project/demo', entry: 'src/index.ts', compositionId: 'Basic', output: 'out/g.png'});
			expect((await waitForJob(client, still.data.jobId)).job.status).toBe('succeeded');
			const calls = fs.readFileSync(marker, 'utf8').trim().split('\n');
			expect(calls.every((c) => c === '--help')).toBe(true);
			await client.close();
		} finally {
			await server.stop();
		}
	});

	it('F16: mismatched Remotion package versions in the workspace → REMOTION_VERSION_MISMATCH', async () => {
		const projects = path.join(ctx.sandbox.serviceDir, '.remotion-mcp', 'cache', 'projects');
		const [id] = fs.readdirSync(projects);
		const [key] = fs.readdirSync(path.join(projects, id, 'workspaces'));
		const pkgFile = path.join(projects, id, 'workspaces', key, 'node_modules', '@remotion', 'cli', 'package.json');
		const original = fs.readFileSync(pkgFile, 'utf8');
		fs.writeFileSync(pkgFile, original.replace(/"version":\s*"4\.0\.541"/, '"version": "4.0.540"'));
		try {
			const sub = await call(ctx.client, 'submit_render', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f16-mismatch.mp4'});
			const {job} = await waitForJob(ctx.client, sub.data.jobId);
			expect(job.status).toBe('failed');
			expect(job.error.code).toBe('REMOTION_VERSION_MISMATCH');
			expect(job.error.details.mismatched).toEqual([{name: '@remotion/cli', version: '4.0.540'}]);
			expect(fs.existsSync(path.join(ctx.sandbox.projectAbs('demo'), 'out', 'f16-mismatch.mp4'))).toBe(false);
		} finally {
			fs.writeFileSync(pkgFile, original);
		}
	});
});
