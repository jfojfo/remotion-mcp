import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {ResolvedConfig} from './config.js';
import type {OpContext} from './context.js';
import {ToolError} from './errors.js';
import {readJsonFile, removeTreeQuiet, writeJsonAtomic} from './fs-utils.js';
import {spawn, type ChildProcess} from 'node:child_process';
import {execQuick, runManaged, terminateGroup} from './process.js';
import type {Toolchain} from './toolchain.js';
import {remotionCliScript} from './workspace.js';

export type BrowserState = {
	mode: 'configured' | 'managed';
	executable: string | null;
	version: string | null;
	probedAt: string | null;
	probeOk: boolean;
	error: string | null;
};

const PROBE_MARKER = 'remotion-mcp-browser-probe-ok';
/** In Remotion's preference order: its own builds ship `headless_shell`. */
const EXECUTABLE_NAMES = ['headless_shell', 'chrome-headless-shell', 'chrome-headless-shell.exe'];

/**
 * One browser for every project: either an explicitly configured executable or a
 * Chrome Headless Shell downloaded once into `.remotion-mcp/cache/browsers/`.
 * Downloads only happen inside `ensure()` (the prepare phase), never on status queries.
 */
export class BrowserManager {
	private readonly stateFile: string;
	private chain: Promise<unknown> = Promise.resolve();

	constructor(private readonly config: ResolvedConfig) {
		this.stateFile = path.join(config.storage.stateDir, 'browser.json');
	}

	get mode(): 'configured' | 'managed' {
		return this.config.browserExecutable ? 'configured' : 'managed';
	}

	managedDir() {
		return path.join(this.config.storage.browsersDir, `${process.platform}-${process.arch}`);
	}

	private findManagedExecutable(): string | null {
		const root = path.join(this.managedDir(), 'node_modules', '.remotion', 'chrome-headless-shell');
		if (!fs.existsSync(root)) return null;
		const found = new Map<string, string>();
		const stack = [root];
		while (stack.length) {
			const dir = stack.pop()!;
			let entries: fs.Dirent[] = [];
			try {
				entries = fs.readdirSync(dir, {withFileTypes: true});
			} catch {
				continue;
			}
			for (const e of entries) {
				const p = path.join(dir, e.name);
				if (e.isDirectory()) stack.push(p);
				else if (e.isFile() && EXECUTABLE_NAMES.includes(e.name) && !found.has(e.name)) {
					try {
						fs.accessSync(p, fs.constants.X_OK);
						found.set(e.name, p);
					} catch {
						// not executable, keep looking
					}
				}
			}
		}
		for (const name of EXECUTABLE_NAMES) {
			if (found.has(name)) return found.get(name)!;
		}
		return null;
	}

	currentExecutable(): string | null {
		if (this.config.browserExecutable) return this.config.browserExecutable;
		return this.findManagedExecutable();
	}

	readState(): BrowserState | null {
		return readJsonFile<BrowserState>(this.stateFile);
	}

	/** Status for get_server_info: only filesystem checks plus the last recorded probe. */
	status() {
		const exe = this.currentExecutable();
		let present = false;
		if (exe) {
			try {
				fs.accessSync(exe, fs.constants.X_OK);
				present = true;
			} catch {
				present = false;
			}
		}
		const state = this.readState();
		const sameExe = state && state.executable === exe;
		return {
			mode: this.mode,
			location: this.mode === 'managed' ? '.remotion-mcp/cache/browsers/' : 'configured browserExecutable',
			present,
			status: !present ? 'missing' : sameExe && state.probeOk ? 'ready' : sameExe && state.error ? 'failed' : 'unchecked',
			version: sameExe ? state.version : null,
			lastProbeAt: sameExe ? state.probedAt : null,
			lastError: sameExe ? state.error : null,
		} as const;
	}

	/** Executable for renders. Fails instead of downloading. */
	requireExecutable(): string {
		const exe = this.currentExecutable();
		if (!exe || !fs.existsSync(exe)) {
			throw new ToolError('BROWSER_UNAVAILABLE', this.mode === 'managed'
				? 'The managed browser is not installed; call prepare_project to download it'
				: 'The configured browserExecutable does not exist', {mode: this.mode});
		}
		return exe;
	}

	ensure(args: {ws: string; toolchain: Toolchain; ctx: OpContext}): Promise<BrowserState> {
		const run = this.chain.then(() => this.ensureLocked(args));
		this.chain = run.catch(() => undefined);
		return run;
	}

	private async ensureLocked({ws, toolchain, ctx}: {ws: string; toolchain: Toolchain; ctx: OpContext}): Promise<BrowserState> {
		ctx.progress('install', {step: 'browser', ratio: 0});
		let exe = this.currentExecutable();
		if (this.mode === 'configured') {
			if (!exe || !fs.existsSync(exe)) {
				return this.fail(exe, 'configured browserExecutable does not exist');
			}
		} else if (!exe) {
			const dir = this.managedDir();
			await fsp.mkdir(dir, {recursive: true});
			const pkg = path.join(dir, 'package.json');
			if (!fs.existsSync(pkg)) {
				fs.writeFileSync(pkg, JSON.stringify({name: 'remotion-mcp-browser-cache', private: true}, null, 2));
			}
			ctx.log('Downloading the managed browser into .remotion-mcp/cache/browsers/');
			const outcome = await runManaged({
				command: toolchain.nodePath,
				args: [remotionCliScript(ws), 'browser', 'ensure'],
				// Remotion stores downloads relative to the nearest package.json of the cwd.
				cwd: dir,
				env: toolchain.env,
				timeoutMs: this.config.timeouts.browserMs,
				label: 'remotion browser ensure',
				signal: ctx.signal,
				onLine: (l) => ctx.log(l),
				onSpawn: (r) => ctx.trackProcess(r),
				onExit: () => ctx.trackProcess(null),
			});
			if (outcome.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled during browser download');
			if (outcome.timedOut) {
				throw new ToolError('OPERATION_TIMEOUT', 'Browser download did not finish in time', {phase: 'install', step: 'browser'});
			}
			exe = this.findManagedExecutable();
			if (outcome.exitCode !== 0 || !exe) {
				return this.fail(exe, 'browser download failed', ctx.tail());
			}
		}
		ctx.progress('install', {step: 'browser', ratio: 0.5});
		const probe = await this.probe(exe!);
		if (!probe.ok) return this.fail(exe, probe.error);
		const state: BrowserState = {
			mode: this.mode,
			executable: exe,
			version: probe.version,
			probedAt: new Date().toISOString(),
			probeOk: true,
			error: null,
		};
		writeJsonAtomic(this.stateFile, state);
		ctx.log(`Browser ready: ${probe.version ?? 'unknown version'}`);
		ctx.progress('install', {step: 'browser', ratio: 1});
		return state;
	}

	private fail(exe: string | null, reason: string, log: string[] = []): never {
		const state: BrowserState = {
			mode: this.mode,
			executable: exe,
			version: null,
			probedAt: new Date().toISOString(),
			probeOk: false,
			error: reason,
		};
		writeJsonAtomic(this.stateFile, state);
		throw new ToolError('BROWSER_UNAVAILABLE', `Browser is not usable: ${reason}`, {mode: this.mode, reason, log});
	}

	/**
	 * Launches the browser headless, opens a page over the DevTools protocol and evaluates
	 * a marker in it. Works for Remotion's headless_shell and for regular Chrome.
	 */
	async probe(exe: string): Promise<{ok: true; version: string | null} | {ok: false; error: string}> {
		const version = await execQuick(exe, ['--version'], {timeoutMs: 20_000});
		const profile = path.join(this.config.storage.browsersDir, `.probe-${crypto.randomBytes(4).toString('hex')}`);
		await fsp.mkdir(profile, {recursive: true});
		try {
			const result = await probePage(exe, profile, 60_000);
			if (!result.ok) return result;
			return {ok: true, version: version.ok ? version.stdout.trim() || null : null};
		} finally {
			await removeTreeQuiet(profile);
		}
	}
}

const probePage = (exe: string, profile: string, timeoutMs: number): Promise<{ok: true} | {ok: false; error: string}> =>
	new Promise((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(
				exe,
				[
					'--headless',
					'--no-sandbox',
					'--disable-gpu',
					'--no-first-run',
					'--no-default-browser-check',
					'--remote-debugging-port=0',
					`--user-data-dir=${profile}`,
					'about:blank',
				],
				{detached: true, stdio: ['ignore', 'ignore', 'pipe']},
			);
		} catch (err) {
			resolve({ok: false, error: `cannot start browser: ${(err as Error).message}`});
			return;
		}
		let settled = false;
		let socket: WebSocket | null = null;
		const finish = (result: {ok: true} | {ok: false; error: string}) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				socket?.close();
			} catch {
				// ignore
			}
			const done = child.pid ? terminateGroup(child.pid, 1000, 3000) : Promise.resolve(true);
			void done.then(() => resolve(result));
		};
		const timer = setTimeout(() => finish({ok: false, error: 'browser did not render the probe page in time'}), timeoutMs);
		child.on('error', (err) => finish({ok: false, error: `cannot start browser: ${(err as NodeJS.ErrnoException).code ?? err.message}`}));
		child.on('exit', (code) => finish({ok: false, error: `browser exited during probe (code ${code})`}));
		let stderr = '';
		child.stderr!.on('data', (chunk: Buffer) => {
			if (socket) return;
			stderr += chunk.toString('utf8');
			const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
			if (m) {
				socket = new WebSocket(m[1]);
				void runCdpProbe(socket).then(finish, (err: Error) => finish({ok: false, error: err.message}));
			}
		});
	});

const runCdpProbe = (ws: WebSocket): Promise<{ok: true} | {ok: false; error: string}> =>
	new Promise((resolve, reject) => {
		let nextId = 1;
		const pending = new Map<number, (msg: {result?: any; error?: {message: string}}) => void>();
		const send = (method: string, params: object = {}, sessionId?: string) =>
			new Promise<any>((res, rej) => {
				const id = nextId++;
				pending.set(id, (msg) => (msg.error ? rej(new Error(`${method}: ${msg.error.message}`)) : res(msg.result)));
				ws.send(JSON.stringify({id, method, params, ...(sessionId ? {sessionId} : {})}));
			});
		ws.addEventListener('message', (ev) => {
			const msg = JSON.parse(String(ev.data)) as {id?: number};
			if (msg.id !== undefined) pending.get(msg.id)?.(msg as never);
		});
		ws.addEventListener('error', () => reject(new Error('DevTools connection failed')));
		ws.addEventListener('open', async () => {
			try {
				const html = `<html><body><p id="m">${PROBE_MARKER}</p></body></html>`;
				const {targetId} = await send('Target.createTarget', {url: `data:text/html,${encodeURIComponent(html)}`});
				const {sessionId} = await send('Target.attachToTarget', {targetId, flatten: true});
				for (let i = 0; i < 100; i++) {
					const {result} = await send(
						'Runtime.evaluate',
						{expression: `document.readyState === 'complete' && document.getElementById('m')?.textContent`, returnByValue: true},
						sessionId,
					);
					if (result?.value === PROBE_MARKER) {
						await send('Browser.close').catch(() => undefined);
						resolve({ok: true});
						return;
					}
					await new Promise((r) => setTimeout(r, 100));
				}
				resolve({ok: false, error: 'probe page did not render its content'});
			} catch (err) {
				reject(err as Error);
			}
		});
	});
