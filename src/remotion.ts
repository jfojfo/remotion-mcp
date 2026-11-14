import fsp from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {ResolvedConfig} from './config.js';
import type {OpContext, Phase} from './context.js';
import {ToolError, type ErrorCode} from './errors.js';
import {runManaged} from './process.js';
import type {Toolchain} from './toolchain.js';
import {remotionCliScript} from './workspace.js';
import type {RenderOptions} from './render-options.js';
import type {ContactOptions} from './render-options.js';

const HELPERS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'helpers');

export type CompositionInfo = {
	id: string;
	width: number;
	height: number;
	fps: number;
	durationInFrames: number;
	durationInSeconds: number;
};

type CliRun = {
	ws: string;
	toolchain: Toolchain;
	ctx: OpContext;
	phase: Phase;
	timeoutMs: number;
	label: string;
	args: string[];
	onLine?: (line: string) => void;
	/** Which failure code to use when nothing more specific is recognised. */
	fallbackCode: ErrorCode;
	fallbackMessage: string;
	input?: string;
	command?: string;
	env?: NodeJS.ProcessEnv;
};

/** Maps CLI/renderer output to a specific error code. */
export const classifyFailure = (lines: string[], fallback: ErrorCode): ErrorCode => {
	const text = lines.join('\n');
	if (/delayRender\(\).*(not cleared|timed out|timeout)|Timeout exceeded|TimeoutError|was called but not cleared/i.test(text)) {
		return 'OPERATION_TIMEOUT';
	}
	if (/Could not find composition with ID|No composition with the ID|Composition .* not found|not found\. Available compositions/i.test(text)) {
		return 'COMPOSITION_NOT_FOUND';
	}
	if (/Cannot use frame \d+|out of range|Frame \d+ is (bigger|larger|not)|frame .* must be (between|less)|cannot render frame/i.test(text)) {
		return 'FRAME_OUT_OF_RANGE';
	}
	if (/Module (build|parse) failed|SyntaxError|Module not found|Can't resolve|Failed to compile|ERROR in /i.test(text)) {
		return 'BUNDLE_FAILED';
	}
	if (/Error loading (image|audio|video)|Failed to load resource|\b404\b|staticFile\(\).*does not exist|could not be loaded|EncodingError|MEDIA_ERR/i.test(text)) {
		return 'ASSET_LOAD_FAILED';
	}
	return fallback;
};

/** The few lines that explain a failure (error messages and file positions), without stack frames. */
export const extractDiagnostics = (lines: string[], max = 8): string[] => {
	const out: string[] = [];
	for (const raw of lines) {
		const line = raw.trim();
		if (!line || /^at\s/.test(line) || /^\d+\s*│/.test(line)) continue;
		if (/error|cannot|could not|failed|not found|can't resolve|timeout|exceeded|\.(tsx?|jsx?):\d+/i.test(line)) {
			if (!out.includes(line)) out.push(line);
		}
	}
	return out.slice(0, max);
};

const MESSAGES: Partial<Record<ErrorCode, string>> = {
	OPERATION_TIMEOUT: 'The project did not finish loading in time (delayRender timeout)',
	COMPOSITION_NOT_FOUND: 'The requested composition does not exist in this project',
	FRAME_OUT_OF_RANGE: 'The requested frame is outside the composition',
	BUNDLE_FAILED: 'Bundling the project failed (syntax error or missing import?)',
	ASSET_LOAD_FAILED: 'An asset could not be loaded during rendering',
};

const runCli = async (run: CliRun) => {
	const lines: string[] = [];
	const outcome = await runManaged({
		command: run.command ?? run.toolchain.nodePath,
		args: run.command ? run.args : [remotionCliScript(run.ws), ...run.args],
		cwd: run.ws,
		env: run.env ?? run.toolchain.env,
		timeoutMs: run.timeoutMs,
		label: run.label,
		signal: run.ctx.signal,
		input: run.input,
		captureStdout: true,
		onLine: (line) => {
			if (line.trim() === '') return;
			lines.push(line);
			if (lines.length > 4000) lines.splice(0, lines.length - 2000);
			run.ctx.log(line);
			run.onLine?.(line);
		},
		onSpawn: (r) => run.ctx.trackProcess(r),
		onExit: () => run.ctx.trackProcess(null),
	});
	if (outcome.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');
	if (outcome.timedOut) {
		throw new ToolError('OPERATION_TIMEOUT', `${run.label} did not finish within ${Math.round(run.timeoutMs / 1000)} s`, {
			phase: run.phase,
			timeoutMs: run.timeoutMs,
			log: lines.slice(-30).map(run.ctx.redact),
		});
	}
	if (outcome.exitCode !== 0) {
		const code = classifyFailure(lines, run.fallbackCode);
		throw new ToolError(code, MESSAGES[code] ?? run.fallbackMessage, {
			phase: run.phase,
			exitCode: outcome.exitCode,
			diagnostics: extractDiagnostics(lines).map(run.ctx.redact),
			log: lines.slice(-40).map(run.ctx.redact),
		});
	}
	return {lines, stdout: outcome.stdout};
};

const percent = /(\d{1,3})%/;

export const bundle = async ({
	ws,
	entry,
	outDir,
	toolchain,
	config,
	ctx,
	timeoutMs = config.timeouts.bundleMs,
}: {
	ws: string;
	entry: string;
	outDir: string;
	toolchain: Toolchain;
	config: ResolvedConfig;
	ctx: OpContext;
	timeoutMs?: number;
}) => {
	ctx.progress('bundle', {ratio: 0});
	await runCli({
		ws,
		toolchain,
		ctx,
		phase: 'bundle',
		timeoutMs,
		label: 'remotion bundle',
		args: ['bundle', entry, `--out-dir=${outDir}`, '--log=info'],
		fallbackCode: 'BUNDLE_FAILED',
		fallbackMessage: 'Bundling the project failed',
		onLine: (line) => {
			const m = /Bundling\s+(\d{1,3})%/.exec(line) ?? (line.includes('Bundling') ? percent.exec(line) : null);
			if (m) ctx.progress('bundle', {ratio: Math.min(1, Number(m[1]) / 100)});
		},
	});
	ctx.progress('bundle', {ratio: 1});
};

export const listCompositions = async ({
	ws,
	serveUrl,
	inputProps,
	browserExecutable,
	toolchain,
	ctx,
	timeoutMs,
	gl,
}: {
	ws: string;
	serveUrl: string;
	inputProps: Record<string, unknown>;
	browserExecutable: string;
	toolchain: Toolchain;
	ctx: OpContext;
	timeoutMs: number;
	gl?: string;
}): Promise<CompositionInfo[]> => {
	const {stdout} = await runCli({
		ws,
		toolchain,
		ctx,
		phase: 'render',
		timeoutMs,
		label: 'composition query',
		command: toolchain.nodePath,
		args: [path.join(HELPERS_DIR, 'list-compositions.cjs')],
		input: JSON.stringify({serveUrl, inputProps, browserExecutable, gl, timeoutInMilliseconds: Math.max(5000, timeoutMs - 5000)}),
		fallbackCode: 'COMPOSITIONS_FAILED',
		fallbackMessage: 'Evaluating the compositions failed',
	});
	const line = stdout.split('\n').find((l) => l.startsWith('__REMOTION_MCP_RESULT__ '));
	if (!line) {
		throw new ToolError('COMPOSITIONS_FAILED', 'Composition query produced no result', {log: ctx.tail()});
	}
	return JSON.parse(line.slice('__REMOTION_MCP_RESULT__ '.length)) as CompositionInfo[];
};

const commonRenderFlags = (browserExecutable: string, propsFile: string) => [
	`--props=${propsFile}`,
	`--browser-executable=${browserExecutable}`,
	'--log=info',
];

export const writePropsFile = async (dir: string, inputProps: Record<string, unknown>) => {
	const file = path.join(dir, 'input-props.json');
	await fsp.writeFile(file, JSON.stringify(inputProps), {mode: 0o600});
	return file;
};

export const renderStill = async ({
	ws,
	serveUrl,
	compositionId,
	frame,
	outFile,
	propsFile,
	browserExecutable,
	toolchain,
	config,
	ctx,
	options = {},
	env,
}: {
	ws: string;
	serveUrl: string;
	compositionId: string;
	frame: number;
	outFile: string;
	propsFile: string;
	browserExecutable: string;
	toolchain: Toolchain;
	config: ResolvedConfig;
	ctx: OpContext;
	options?: RenderOptions;
	env?: NodeJS.ProcessEnv;
}) => {
	ctx.progress('render', {current: 0, total: 1, ratio: 0});
	await runCli({
		ws,
		toolchain,
		ctx,
		phase: 'render',
		timeoutMs: config.timeouts.stillMs,
		label: 'remotion still',
		args: [
			'still',
			serveUrl,
			compositionId,
			outFile,
			`--frame=${frame}`,
			'--image-format=png',
			...commonRenderFlags(browserExecutable, propsFile),
			...renderOptionFlags(options, true),
		],
		env,
		fallbackCode: 'RENDER_FAILED',
		fallbackMessage: 'Rendering the still failed',
	});
	ctx.progress('render', {current: 1, total: 1, ratio: 1});
};

export const renderVideo = async ({
	ws,
	serveUrl,
	compositionId,
	outFile,
	propsFile,
	browserExecutable,
	toolchain,
	config,
	ctx,
	options = {},
	env,
}: {
	ws: string;
	serveUrl: string;
	compositionId: string;
	outFile: string;
	propsFile: string;
	browserExecutable: string;
	toolchain: Toolchain;
	config: ResolvedConfig;
	ctx: OpContext;
	options?: RenderOptions;
	env?: NodeJS.ProcessEnv;
}) => {
	ctx.progress('render', {step: 'frames', ratio: 0});
	const args = [
		'render',
		serveUrl,
		compositionId,
		outFile,
		`--codec=${options.codec ?? 'h264'}`,
		...commonRenderFlags(browserExecutable, propsFile),
		...renderOptionFlags(options),
	];
	if (config.renderConcurrency) args.push(`--concurrency=${config.renderConcurrency}`);
	await runCli({
		ws,
		toolchain,
		ctx,
		phase: 'render',
		timeoutMs: config.timeouts.renderMs,
		label: 'remotion render',
		args,
		env,
		fallbackCode: 'RENDER_FAILED',
		fallbackMessage: 'Rendering the video failed',
		onLine: (line) => {
			const m = /^(Rendered|Encoded|Stitched)\s+(\d+)\/(\d+)/.exec(line.trim());
			if (m) {
				const current = Number(m[2]);
				const total = Number(m[3]);
				ctx.progress('render', {
					step: m[1] === 'Rendered' ? 'frames' : 'encode',
					current,
					total,
					ratio: total > 0 ? current / total : 0,
				});
			}
		},
	});
	ctx.progress('render', {step: 'encode', ratio: 1});
};

export const renderOptionFlags = (p: RenderOptions, still = false): string[] => {
	const args: string[] = [];
	if (p.gl !== undefined) args.push(`--gl=${p.gl}`);
	if (p.scale !== undefined) args.push(`--scale=${p.scale}`);
	if (still) return args;
	if (p.frameRange) args.push(`--frames=${p.frameRange[0]}-${p.frameRange[1]}`);
	for (const [key, flag] of [['crf', 'crf'], ['pixelFormat', 'pixel-format'], ['colorSpace', 'color-space'], ['imageFormat', 'image-format'], ['x264Preset', 'x264-preset'], ['videoBitrate', 'video-bitrate'], ['proResProfile', 'prores-profile'], ['hardwareAcceleration', 'hardware-acceleration']] as const) {
		if (p[key] !== undefined) args.push(`--${flag}=${p[key]}`);
	}
	return args;
};

export const renderContact = async (args: {
	ws: string; serveUrl: string; compositionId: string; browserExecutable: string;
	toolchain: Toolchain; ctx: OpContext; env: NodeJS.ProcessEnv; config: ResolvedConfig;
	options: ContactOptions; inputProps: Record<string, unknown>; outDir: string;
}): Promise<{fps: number}> => {
	args.ctx.progress('render', {step: 'frames', current: 0, total: args.options.frames.length, ratio: 0});
	const result = await runCli({
		ws: args.ws, toolchain: args.toolchain, ctx: args.ctx, env: args.env,
		phase: 'render', timeoutMs: args.config.timeouts.stillMs,
		command: args.toolchain.nodePath, args: [path.join(HELPERS_DIR, 'render-contact.cjs')],
		label: 'contact sheet frames', fallbackCode: 'RENDER_FAILED', fallbackMessage: 'Rendering contact sheet frames failed',
		input: JSON.stringify({...args.options, serveUrl: args.serveUrl, compositionId: args.compositionId, browserExecutable: args.browserExecutable, inputProps: args.inputProps, outDir: args.outDir, timeoutMs: args.config.timeouts.stillMs, scale: args.options.scale ?? 0.25}),
		onLine: line => {
			const m = /^Rendered (\d+)\/(\d+)/.exec(line);
			if (m) args.ctx.progress('render', {step: 'frames', current: Number(m[1]), total: Number(m[2]), ratio: Number(m[1]) / Number(m[2])});
		},
	});
	const line = result.stdout.split('\n').find(l => l.startsWith('__REMOTION_MCP_RESULT__ '));
	if (!line) throw new ToolError('RENDER_FAILED', 'Contact sheet produced no metadata');
	return JSON.parse(line.slice('__REMOTION_MCP_RESULT__ '.length));
};

export const instrumentBrowser = async (tmp: string, executable: string, toolchain: Toolchain, gl?: string) => {
	const launcher = path.join(tmp, 'browser-launcher.cjs');
	await fsp.writeFile(launcher, '#!/usr/bin/env node\n' + await fsp.readFile(path.join(HELPERS_DIR, 'browser-launcher.cjs'), 'utf8'), {mode: 0o700});
	const output = path.join(tmp, 'gpu.json');
	return {
		browserExecutable: launcher,
		env: {...toolchain.env, REMOTION_MCP_GPU_SETTINGS: JSON.stringify({executable, output, gl})},
		read: async (): Promise<Record<string, unknown>> => {
			try { return JSON.parse(await fsp.readFile(output, 'utf8')); }
			catch { return {source: 'unknown', glRequested: gl ?? null, renderer: null, acceleration: 'unknown', reason: 'No CDP GPU information was available from the render browser', videoEncoder: {source: 'unknown', encoder: null}}; }
		},
	};
};

/** Runs the project's own ffprobe/ffmpeg (shipped with @remotion/compositor-*). */
export const runMediaTool = async ({
	ws,
	tool,
	args,
	toolchain,
	ctx,
	timeoutMs,
}: {
	ws: string;
	tool: 'ffprobe' | 'ffmpeg';
	args: string[];
	toolchain: Toolchain;
	ctx: OpContext;
	timeoutMs: number;
}) => {
	const stderr: string[] = [];
	const outcome = await runManaged({
		command: toolchain.nodePath,
		args: [remotionCliScript(ws), tool, ...args],
		cwd: ws,
		env: toolchain.env,
		timeoutMs,
		label: `remotion ${tool}`,
		signal: ctx.signal,
		captureStdout: true,
		onLine: (line, stream) => {
			if (stream === 'stderr' && line.trim()) {
				stderr.push(line);
				ctx.log(line);
			}
		},
		onSpawn: (r) => ctx.trackProcess(r),
		onExit: () => ctx.trackProcess(null),
	});
	if (outcome.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');
	if (outcome.timedOut) throw new ToolError('OPERATION_TIMEOUT', `${tool} did not finish in time`, {phase: 'verify'});
	return {exitCode: outcome.exitCode, stdout: outcome.stdout, stderr};
};
