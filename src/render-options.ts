import {z} from 'zod';
import {ToolError} from './errors.js';

export const MIN_REMOTION_TIMEOUT_MS = 7000;

export const glSchema = z.enum(['angle', 'swangle', 'egl', 'swiftshader', 'vulkan', 'angle-egl']).describe('Browser GL backend. Omit for the service/browser default; swangle requests software rendering. Actual GPU evidence is reported in the job result.');
export const previewFields = {
	timeoutInMilliseconds: z.number().int().min(MIN_REMOTION_TIMEOUT_MS).max(2147483647).optional().describe('Remotion delayRender timeout in milliseconds (minimum 7000). The server render deadline still applies.'),
	delivery: z.enum(['download', 'shared']).optional().describe('download (service default): immutable server artifact, retrieved with public HTTP GET/HEAD without Authorization. shared: explicitly write to legacy shared project out/. Uploaded projects require download; no automatic fallback.'),
	overwrite: z.boolean().optional().describe('Only for delivery:shared: true allows replacing an existing shared output. Omit entirely for download; local download overwrite is a client option.'),
	gl: glSchema.optional(),
	scale: z.number().positive().max(16).optional().describe('Resolution multiplier, >0 and <=16. Omit for project/Remotion video/still defaults (normally 1); contact sheets default to 0.25. Video dimensions must match pixel-format requirements.'),
};
const rate = z.string().max(24).regex(/^\d+(?:\.\d+)?[kKmM]?$/).refine(value => parseFloat(value) > 0, 'Must be positive');
export const videoFields = {
	...previewFields,
	concurrency: z.number().int().positive().optional().describe('Parallel frames for this video render. May be lowered for a retry. Limited by server cores and the configured renderConcurrency.'),
	frameRange: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional().describe('Inclusive zero-based [start,end], e.g. [300,359] renders 60 frames at their original animation times. Omit for the full composition.'),
	codec: z.enum(['h264', 'prores', 'wav']).optional().describe('h264 (default) requires .mp4; prores requires .mov; wav renders only audio to .wav. Uses the project-local Remotion CLI.'),
	crf: z.number().min(0).max(51).optional().describe('H.264 quality 0..51; lower is higher quality/larger. Overrides project config when supplied. Cannot combine with videoBitrate, hardware encoding or ProRes.'),
	pixelFormat: z.enum(['yuv420p', 'yuv422p', 'yuv444p', 'yuv420p10le', 'yuv422p10le', 'yuv444p10le', 'yuva444p10le']).optional().describe('Per-call output pixel format. H.264 normally uses yuv420p; ProRes defaults to yuv422p10le, or yuva444p10le for 4444 profiles. Actual format is verified in artifact.media.'),
	colorSpace: z.enum(['default', 'bt601', 'bt709', 'bt2020-ncl']).optional().describe('Per-call output color-space option; bt709 is suitable for HD delivery. See artifact.media for actual color metadata/range.'),
	imageFormat: z.enum(['jpeg', 'png']).optional().describe('Intermediate video frame format, not final container. png avoids JPEG full-range frame conversion; final codec/pixelFormat/colorSpace still determine the output.'),
	x264Preset: z.enum(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo']).optional().describe('H.264 encoding speed/compression preset; overrides project config. Not available for ProRes.'),
	maxRate: rate.optional().describe('H.264 VBV maximum rate, e.g. 20M. Supply bufferSize too.'),
	bufferSize: rate.optional().describe('H.264 VBV buffer in bits, e.g. 40M for two seconds at 20M. Supply maxRate too.'),
	videoBitrate: z.string().regex(/^\d+(?:\.\d+)?[kKmM]?$/).max(24).optional().describe('H.264 target bitrate, e.g. 4M or 800k. Cannot combine with crf; not available for ProRes.'),
	proResProfile: z.enum(['4444-xq', '4444', 'hq', 'standard', 'light', 'proxy']).optional().describe('ProRes quality/profile; requires codec:prores. Controls quality instead of crf; 4444 profiles support alpha pixel formats.'),
	hardwareAcceleration: z.enum(['disable', 'if-possible', 'required']).optional().describe('Video encoder hardware policy, independent of browser GL/GPU. Hardware encoding cannot combine with crf.'),
};
export const contactFields = {
	...previewFields,
	reusePage: z.boolean().optional().describe('Opt in to one shared render page for all frames (Remotion 4.x >=4.0.541). Uses video frame rendering semantics. Default uses independent stills.'),
	failFast: z.boolean().optional().describe('Stop on the first frame error. By default retry once and deliver a labelled partial sheet if other frames succeeded.'),
	frames: z.array(z.number().int().nonnegative()).min(1).max(24).describe('1..24 distinct zero-based frame numbers, rendered and placed in the requested order.'),
	columns: z.number().int().min(1).max(6).optional().describe('Contact-sheet columns, 1..6; default 3.'),
};
export const previewSchema = z.object(previewFields);
export const videoSchema = z.object(videoFields);
export const contactSchema = z.object(contactFields);
export type RenderOptions = z.infer<typeof videoSchema>;
export type ContactOptions = z.infer<typeof contactSchema>;

export const parseRenderOptions = (type: 'still' | 'render' | 'contact', args: object): RenderOptions & Partial<ContactOptions> => {
	const parsed = (type === 'render' ? videoSchema : type === 'contact' ? contactSchema : previewSchema).safeParse(args);
	if (!parsed.success) throw new ToolError('INVALID_ARGUMENT', 'Invalid render options', {issues: parsed.error.issues});
	const p = parsed.data as RenderOptions & Partial<ContactOptions>;
	if (p.frameRange && p.frameRange[0] > p.frameRange[1]) throw new ToolError('INVALID_ARGUMENT', 'frameRange start must not exceed end');
	if (p.frames && new Set(p.frames).size !== p.frames.length) throw new ToolError('INVALID_ARGUMENT', 'frames must not contain duplicates');
	if ((p.maxRate === undefined) !== (p.bufferSize === undefined)) throw new ToolError('INVALID_ARGUMENT', 'Supply maxRate and bufferSize together');
	if (p.maxRate && (p.codec ?? 'h264') !== 'h264') throw new ToolError('INVALID_ARGUMENT', 'maxRate and bufferSize require H.264');
	if (p.codec === 'wav') {
		const videoOnly = ['crf', 'scale', 'pixelFormat', 'colorSpace', 'imageFormat', 'x264Preset', 'videoBitrate', 'proResProfile', 'hardwareAcceleration'] as const;
		const field = videoOnly.find(key => p[key] !== undefined);
		if (field) throw new ToolError('INVALID_ARGUMENT', `${field} is a video option and cannot be used for WAV audio`, {field});
	}
	if (p.crf !== undefined && (p.videoBitrate !== undefined || (p.hardwareAcceleration && p.hardwareAcceleration !== 'disable'))) {
		throw new ToolError('INVALID_ARGUMENT', 'crf cannot be combined with videoBitrate or hardware encoding');
	}
	if (p.codec === 'prores') {
		if (p.crf !== undefined || p.x264Preset !== undefined || p.videoBitrate !== undefined) throw new ToolError('INVALID_ARGUMENT', 'ProRes uses proResProfile, not CRF, x264Preset or videoBitrate');
		const alpha = p.proResProfile === '4444' || p.proResProfile === '4444-xq';
		const allowed = alpha ? ['yuv444p10le', 'yuva444p10le'] : ['yuv422p10le'];
		if (p.pixelFormat && !allowed.includes(p.pixelFormat)) throw new ToolError('INVALID_ARGUMENT', 'pixelFormat is incompatible with the ProRes profile');
		p.pixelFormat ??= alpha ? 'yuva444p10le' : 'yuv422p10le';
	} else if (p.proResProfile !== undefined || p.pixelFormat === 'yuva444p10le') {
		throw new ToolError('INVALID_ARGUMENT', 'ProRes profile/alpha pixel format requires codec prores');
	}
	return p;
};
