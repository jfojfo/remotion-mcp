import fsp from 'node:fs/promises';
import {PNG} from 'pngjs';
import type {ResolvedConfig} from './config.js';
import type {OpContext} from './context.js';
import {ToolError} from './errors.js';
import {runMediaTool} from './remotion.js';
import type {Toolchain} from './toolchain.js';

export type PngMetadata = {format: 'png'; width: number; height: number};

export type Mp4Metadata = {
	format: 'mp4';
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
};

export type MediaMetadata = PngMetadata | Mp4Metadata;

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
};

/** ffprobe with frame counting, then a full decode with ffmpeg; both are project-local. */
export const verifyMp4 = async ({
	file,
	ws,
	toolchain,
	config,
	ctx,
}: {
	file: string;
	ws: string;
	toolchain: Toolchain;
	config: ResolvedConfig;
	ctx: OpContext;
}): Promise<Mp4Metadata> => {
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
		throw new ToolError('VERIFY_FAILED', 'ffprobe could not read the rendered MP4', {log: probe.stderr.slice(-20).map(ctx.redact)});
	}
	let parsed: {streams?: ProbeStream[]; format?: {format_name?: string; duration?: string}};
	try {
		parsed = JSON.parse(probe.stdout);
	} catch {
		throw new ToolError('VERIFY_FAILED', 'ffprobe output was not JSON');
	}
	const streams = parsed.streams ?? [];
	const video = streams.find((s) => s.codec_type === 'video');
	const audio = streams.find((s) => s.codec_type === 'audio');
	const container = parsed.format?.format_name ?? '';
	if (!container.split(',').includes('mp4')) {
		throw new ToolError('VERIFY_FAILED', 'Output is not an MP4 container', {container});
	}
	if (!video || video.codec_name !== 'h264') {
		throw new ToolError('VERIFY_FAILED', 'Output has no H.264 video stream', {videoCodec: video?.codec_name ?? null});
	}
	const frames = Number(video.nb_read_frames ?? video.nb_frames ?? 0);
	if (!Number.isFinite(frames) || frames <= 0) {
		throw new ToolError('VERIFY_FAILED', 'Video stream contains no decodable frames');
	}

	ctx.progress('verify', {step: 'decode', ratio: 0.5});
	const decode = await runMediaTool({
		ws,
		tool: 'ffmpeg',
		// Remotion's ffmpeg build has no wrapped_avframe encoder; decode into raw codecs instead.
		args: ['-v', 'error', '-nostdin', '-i', file, '-map', '0:v', '-map', '0:a?', '-c:v', 'rawvideo', '-c:a', 'pcm_s16le', '-f', 'null', '-'],
		toolchain,
		ctx,
		timeoutMs: config.timeouts.verifyMs,
	});
	if (decode.exitCode !== 0 || decode.stderr.length > 0) {
		throw new ToolError('VERIFY_FAILED', 'Full decode of the rendered MP4 reported errors', {
			exitCode: decode.exitCode,
			log: decode.stderr.slice(-20).map(ctx.redact),
		});
	}
	ctx.progress('verify', {step: 'decode', ratio: 1});
	const fps = parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate);
	return {
		format: 'mp4',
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
	};
};
