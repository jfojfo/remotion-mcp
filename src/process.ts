import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {StringDecoder} from 'node:string_decoder';
import {ToolError} from './errors.js';

const execFileAsync = promisify(execFile);

export type ProcessRecord = {
	pid: number;
	/** Process group (the child is started as a group leader). */
	pgid: number;
	/** `ps -o lstart=` of the leader, used to tell it apart from a recycled PID after restart. */
	startedAt: string | null;
	label: string;
};

export type RunResult = {exitCode: number | null; signal: NodeJS.Signals | null};

export type RunOptions = {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
	label: string;
	signal?: AbortSignal;
	onLine?: (line: string, stream: 'stdout' | 'stderr') => void;
	onSpawn?: (record: ProcessRecord) => void;
	onExit?: () => void;
	/** Optional stdin payload. */
	input?: string;
	/** Collect stdout in memory (bounded). */
	captureStdout?: boolean;
};

export type RunOutcome = RunResult & {stdout: string; timedOut: boolean; aborted: boolean};

const KILL_GRACE_MS = 3000;

export const processStartTime = async (pid: number): Promise<string | null> => {
	try {
		const {stdout} = await execFileAsync('ps', ['-o', 'lstart=', '-p', String(pid)], {timeout: 5000});
		const value = stdout.trim();
		return value === '' ? null : value;
	} catch {
		return null;
	}
};

/** PIDs whose process group is `pgid`. Zombies have already exited and are not counted. */
export const processGroupMembers = async (pgid: number): Promise<number[]> => {
	if (!Number.isInteger(pgid) || pgid <= 1) return [];
	try {
		const {stdout} = await execFileAsync('ps', ['-A', '-o', 'pid=,pgid=,stat='], {timeout: 5000, maxBuffer: 8 * 1024 * 1024});
		return stdout
			.split('\n')
			.map((l) => l.trim().split(/\s+/))
			.filter(([pid, g, stat]) => /^\d+$/.test(pid ?? '') && Number(g) === pgid && !stat?.startsWith('Z'))
			.map(([pid]) => Number(pid));
	} catch {
		return [];
	}
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Never signal pgid 0/1 or garbage: `kill(-1)` would hit every process we may signal. */
const isSafePgid = (pgid: number) => Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid;

const signalGroup = (pgid: number, signal: NodeJS.Signals) => {
	if (!isSafePgid(pgid)) return false;
	try {
		process.kill(-pgid, signal);
		return true;
	} catch {
		return false;
	}
};

/**
 * Terminates a whole process group: SIGTERM, then SIGKILL after a grace period.
 * Resolves `true` once no member of the group is left.
 */
export const terminateGroup = async (pgid: number, graceMs = KILL_GRACE_MS, confirmMs = 5000): Promise<boolean> => {
	if (!isSafePgid(pgid)) return false;
	signalGroup(pgid, 'SIGTERM');
	const deadline = Date.now() + graceMs;
	while (Date.now() < deadline) {
		if ((await processGroupMembers(pgid)).length === 0) return true;
		await sleep(150);
	}
	signalGroup(pgid, 'SIGKILL');
	const confirmDeadline = Date.now() + confirmMs;
	while (Date.now() < confirmDeadline) {
		if ((await processGroupMembers(pgid)).length === 0) return true;
		await sleep(150);
	}
	return (await processGroupMembers(pgid)).length === 0;
};

/**
 * Runs a command as its own process group without a shell. Output is split into lines
 * on both `\n` and `\r` (progress bars). Timeout and abort kill the entire group.
 */
export const runManaged = (opts: RunOptions): Promise<RunOutcome> => {
	return new Promise<RunOutcome>((resolve, reject) => {
		if (opts.signal?.aborted) {
			resolve({exitCode: null, signal: null, stdout: '', timedOut: false, aborted: true});
			return;
		}
		let child;
		try {
			child = spawn(opts.command, opts.args, {
				cwd: opts.cwd,
				env: opts.env,
				detached: true,
				stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
				shell: false,
			});
		} catch (err) {
			reject(new ToolError('TOOLCHAIN_UNAVAILABLE', `Cannot start ${opts.label}`, {reason: (err as Error).message}));
			return;
		}
		let timedOut = false;
		let aborted = false;
		let stdout = '';
		let settled = false;
		let killing: Promise<boolean> | null = null;
		const pid = child.pid;

		const kill = () => {
			if (pid === undefined || killing) return;
			killing = terminateGroup(pid);
		};

		child.on('error', (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(
				new ToolError('TOOLCHAIN_UNAVAILABLE', `Cannot start ${opts.label}: ${(err as NodeJS.ErrnoException).code ?? err.message}`, {
					label: opts.label,
				}),
			);
		});

		if (pid !== undefined) {
			const record: ProcessRecord = {pid, pgid: pid, startedAt: null, label: opts.label};
			opts.onSpawn?.(record);
			void processStartTime(pid).then((startedAt) => {
				if (!settled && startedAt) opts.onSpawn?.({...record, startedAt});
			});
		}

		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, opts.timeoutMs);
		const onAbort = () => {
			aborted = true;
			kill();
		};
		opts.signal?.addEventListener('abort', onAbort, {once: true});

		const cleanup = () => {
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onAbort);
		};

		const lineSplitter = (stream: 'stdout' | 'stderr') => {
			let pending = '';
			const decoder = new StringDecoder('utf8');
			const source = stream === 'stdout' ? child.stdout : child.stderr;
			source?.on('end', () => {
				pending += decoder.end();
				if (pending) opts.onLine?.(pending, stream);
			});
			return (chunk: Buffer) => {
				const text = decoder.write(chunk);
				if (stream === 'stdout' && opts.captureStdout && stdout.length < 16 * 1024 * 1024) {
					stdout += text;
				}
				pending += text;
				const parts = pending.split(/\r\n|\n|\r/);
				pending = parts.pop() ?? '';
				for (const p of parts) opts.onLine?.(p, stream);
				if (pending.length > 64 * 1024) {
					opts.onLine?.(pending, stream);
					pending = '';
				}
			};
		};
		child.stdout?.on('data', lineSplitter('stdout'));
		child.stderr?.on('data', lineSplitter('stderr'));
		if (opts.input !== undefined) {
			child.stdin?.end(opts.input);
		}

		child.on('close', async (exitCode, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			// The leader may exit while grandchildren (browser, compositor) linger.
			if (pid !== undefined) {
				if (killing) await killing;
				else if ((await processGroupMembers(pid)).length > 0) await terminateGroup(pid);
			}
			opts.onExit?.();
			resolve({exitCode, signal, stdout, timedOut, aborted});
		});
	});
};

/** Short-lived helper invocation that is not tied to a job (version probes etc.). */
export const execQuick = async (
	command: string,
	args: string[],
	{cwd, env, timeoutMs = 20_000}: {cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number} = {},
): Promise<{ok: boolean; stdout: string; stderr: string; code: string | number | null}> => {
	try {
		const {stdout, stderr} = await execFileAsync(command, args, {cwd, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024});
		return {ok: true, stdout, stderr, code: 0};
	} catch (err) {
		const e = err as NodeJS.ErrnoException & {stdout?: string; stderr?: string; code?: string | number};
		return {ok: false, stdout: e.stdout ?? '', stderr: e.stderr ?? '', code: e.code ?? null};
	}
};
