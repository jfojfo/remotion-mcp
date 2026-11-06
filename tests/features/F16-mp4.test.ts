import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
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
