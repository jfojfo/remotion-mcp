import fsp from 'node:fs/promises';
import {PNG} from 'pngjs';
import type {ResolvedConfig} from './config.js';
import type {OpContext} from './context.js';
import {ToolError} from './errors.js';
import {runMediaTool} from './remotion.js';
import type {Toolchain} from './toolchain.js';

type RenderEvidence = {gpu?: Record<string, unknown>; requestedOptions?: Record<string, unknown>};
export type PngMetadata = RenderEvidence & {format: 'png'; width: number; height: number; cells?: {frame: number; seconds: number; x: number; y: number; width: number; height: number}[]};

export type Mp4Metadata = RenderEvidence & {
	format: 'mp4' | 'mov';
	container: string;
	width: number;
	height: number;
	videoCodec: string;
	fps: number;
	frames: number;
	durationInSeconds: number;
	audioCodec: string | null;
	audioChannels: number | null;
	audioSampleRate: number | null;
	pixelFormat: string | null;
	colorRange: string | null;
	colorSpace: string | null;
	colorPrimaries: string | null;
	colorTransfer: string | null;
	bitrate: number | null;
	profile: string | null;
	majorBrand: string | null;
	proResProfile: string | null;
};

type WavMetadata = {format: 'wav'; audioCodec: string; audioChannels: number; audioSampleRate: number; durationInSeconds: number};
export type MediaMetadata = PngMetadata | Mp4Metadata | WavMetadata;

/** Fully decodes the PNG (including CRC checks); a partial file fails here. */
export const verifyPng = async (file: string): Promise<PngMetadata> => {
	const buf = await fsp.readFile(file);
	try {
		const png = PNG.sync.read(buf, {checkCRC: true});
		if (png.width <= 0 || png.height <= 0) throw new Error('empty image');
		return {format: 'png', width: png.width, height: png.height};
	} catch (err) {
		throw new ToolError('VERIFY_FAILED', 'The rendered PNG cannot be decoded', {reason: (err as Error).message});
	}
};

const parseRate = (rate: string | undefined) => {
	if (!rate) return 0;
	const [n, d] = rate.split('/').map(Number);
	return d ? n / d : n;
};

type ProbeStream = {
	codec_type?: string;
	codec_name?: string;
	width?: number;
	height?: number;
	r_frame_rate?: string;
	avg_frame_rate?: string;
	nb_read_frames?: string;
	nb_frames?: string;
	duration?: string;
	channels?: number;
	sample_rate?: string;
	pix_fmt?: string;
	color_range?: string;
	color_space?: string;
	color_primaries?: string;
	color_transfer?: string;
	bit_rate?: string;
	profile?: string;
	codec_tag_string?: string;
};

/** ffprobe with frame counting, then a full decode with ffmpeg; both are project-local. */
export const verifyMedia = async ({
	file,
	ws,
	toolchain,
	config,
	ctx,
	expected = {},
}: {
	file: string;
	ws: string;
	toolchain: Toolchain;
	config: ResolvedConfig;
	ctx: OpContext;
	expected?: {codec?: 'h264' | 'prores' | 'wav'; frames?: number; width?: number; height?: number; fps?: number; pixelFormat?: string; proResProfile?: string};
}): Promise<Mp4Metadata | WavMetadata> => {
	ctx.progress('verify', {step: 'probe', ratio: 0});
	const probe = await runMediaTool({
		ws,
		tool: 'ffprobe',
		args: ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file],
		toolchain,
		ctx,
		timeoutMs: config.timeouts.verifyMs,
	});
	if (probe.exitCode !== 0) {
		throw new ToolError('VERIFY_FAILED', 'ffprobe could not read the rendered file', {log: probe.stderr.slice(-20).map(ctx.redact)});
	}
	let parsed: {streams?: ProbeStream[]; format?: {format_name?: string; duration?: string; tags?: {major_brand?: string}}};
	try {
		parsed = JSON.parse(probe.stdout);
	} catch {
		throw new ToolError('VERIFY_FAILED', 'ffprobe output was not JSON');
	}
	const streams = parsed.streams ?? [];
	const video = streams.find((s) => s.codec_type === 'video');
	const audio = streams.find((s) => s.codec_type === 'audio');
	const container = parsed.format?.format_name ?? '';
	const codec = expected.codec ?? 'h264';
	const decode = async (maps: string[]) => {
		ctx.progress('verify', {step: 'decode', ratio: 0.5});
		const result = await runMediaTool({
			ws,
			tool: 'ffmpeg',
			// Remotion's ffmpeg build has no wrapped_avframe encoder; decode into raw codecs instead.
			args: ['-v', 'error', '-nostdin', '-i', file, ...maps, '-c:a', 'pcm_s16le', '-f', 'null', '-'],
			toolchain,
			ctx,
			timeoutMs: config.timeouts.verifyMs,
		});
		if (result.exitCode !== 0 || result.stderr.length > 0) {
			throw new ToolError('VERIFY_FAILED', 'Full decode of the rendered file reported errors', {
				exitCode: result.exitCode,
				log: result.stderr.slice(-20).map(ctx.redact),
			});
		}
		ctx.progress('verify', {step: 'decode', ratio: 1});
	};
	if (codec === 'wav') {
		const durationInSeconds = Number(audio?.duration ?? parsed.format?.duration);
		const audioSampleRate = Number(audio?.sample_rate);
		if (container !== 'wav' || video || !audio?.codec_name?.startsWith('pcm_') || !audio.channels ||
			!(audioSampleRate > 0) || !Number.isFinite(durationInSeconds) || durationInSeconds <= 0) {
			throw new ToolError('VERIFY_FAILED', 'Expected a nonempty PCM WAV audio track', {container, audioCodec: audio?.codec_name});
		}
		if (expected.frames && expected.fps && Math.abs(durationInSeconds - expected.frames / expected.fps) > 1 / expected.fps) {
			throw new ToolError('VERIFY_FAILED', 'WAV duration differs from the requested frame range', {expectedFrames: expected.frames, fps: expected.fps, durationInSeconds});
		}
		await decode(['-map', '0:a']);
		return {format: 'wav', audioCodec: audio.codec_name, audioChannels: audio.channels, audioSampleRate, durationInSeconds};
	}
	const majorBrand = parsed.format?.tags?.major_brand ?? null;
	if (!container.split(',').includes(codec === 'prores' ? 'mov' : 'mp4')) {
		throw new ToolError('VERIFY_FAILED', 'Output has an unexpected container', {container, codec});
	}
	if (codec === 'prores' && majorBrand !== 'qt  ') throw new ToolError('VERIFY_FAILED', 'ProRes output is not a QuickTime MOV', {majorBrand});
	if (!video || video.codec_name !== codec) {
		throw new ToolError('VERIFY_FAILED', 'Output has an unexpected video codec', {expected: codec, videoCodec: video?.codec_name ?? null});
	}
	const proResProfile = codec === 'prores' ? ({apco: 'proxy', apcs: 'light', apcn: 'standard', apch: 'hq', ap4h: '4444', ap4x: '4444-xq'} as Record<string, string>)[video.codec_tag_string ?? ''] ?? null : null;
	if (expected.proResProfile && proResProfile !== expected.proResProfile) throw new ToolError('VERIFY_FAILED', 'ProRes profile differs from the request', {expected: expected.proResProfile, actual: proResProfile});
	const frames = Number(video.nb_read_frames ?? video.nb_frames ?? 0);
	if (!Number.isFinite(frames) || frames <= 0) {
		throw new ToolError('VERIFY_FAILED', 'Video stream contains no decodable frames');
	}
	const fps = parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate);
	for (const [field, actual] of Object.entries({frames, width: video.width, height: video.height, pixelFormat: video.pix_fmt})) {
		const value = expected[field as keyof typeof expected];
		if (value !== undefined && value !== actual) throw new ToolError('VERIFY_FAILED', `Rendered ${field} differs from the request`, {expected: value, actual, ...(field === 'pixelFormat' ? {hint: 'For limited-range H.264 try colorSpace:bt709 with imageFormat:png; JPEG input may retain full range'} : {})});
	}
	if (expected.fps !== undefined && Math.abs(fps - expected.fps) > 0.001) throw new ToolError('VERIFY_FAILED', 'Rendered fps differs from composition', {expected: expected.fps, actual: fps});

	await decode(['-map', '0:v', '-map', '0:a?', '-c:v', 'rawvideo']);
	return {
		format: codec === 'prores' ? 'mov' : 'mp4',
		container,
		width: video.width ?? 0,
		height: video.height ?? 0,
		videoCodec: video.codec_name,
		fps: Math.round(fps * 1000) / 1000,
		frames,
		durationInSeconds: Number(video.duration ?? parsed.format?.duration ?? 0),
		audioCodec: audio?.codec_name ?? null,
		audioChannels: audio?.channels ?? null,
		audioSampleRate: audio?.sample_rate ? Number(audio.sample_rate) : null,
		pixelFormat: video.pix_fmt ?? null,
		colorRange: video.color_range ?? null,
		colorSpace: video.color_space ?? null,
		colorPrimaries: video.color_primaries ?? null,
		colorTransfer: video.color_transfer ?? null,
		bitrate: video.bit_rate && Number.isFinite(Number(video.bit_rate)) ? Number(video.bit_rate) : null,
		profile: video.profile ?? null,
		majorBrand,
		proResProfile,
	};
};
