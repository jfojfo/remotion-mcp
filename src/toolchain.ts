import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {ResolvedConfig} from './config.js';
import {ToolError} from './errors.js';
import {execQuick} from './process.js';

export type ToolStatus = {
	status: 'available' | 'missing' | 'failed';
	/** Display form: command name or a redacted path. */
	command: string;
	version?: string;
	error?: string;
};

export type NodeInfo = ToolStatus & {abi?: string; platform?: string; arch?: string};

export type Toolchain = {
	nodePath: string;
	npmPath: string;
	node: NodeInfo;
	npm: ToolStatus;
	/** Environment for project subprocesses; the configured Node comes first on PATH. */
	env: NodeJS.ProcessEnv;
};

const isExecutable = (p: string) => {
	try {
		fs.accessSync(p, fs.constants.X_OK);
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
};

export const which = (command: string, envPath = process.env.PATH ?? ''): string | null => {
	if (command.includes('/')) return isExecutable(command) ? command : null;
	for (const dir of envPath.split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, command);
		if (isExecutable(candidate)) return candidate;
	}
	return null;
};

export const resolveNodePath = (config: ResolvedConfig) => (config.node ? config.node : process.execPath);

export const resolveNpmPath = (config: ResolvedConfig, nodePath: string): string | null => {
	if (config.npm) return config.npm.includes('/') ? config.npm : which(config.npm);
	const sibling = path.join(path.dirname(nodePath), 'npm');
	if (isExecutable(sibling)) return sibling;
	return which('npm');
};

/** Variables that must not leak from the service into project processes. */
const STRIPPED_ENV = ['REMOTION_MCP_TOKEN', 'REMOTION_MCP_TOKEN_FILE', 'NODE_OPTIONS', 'NODE_ENV', 'npm_config_prefix'];

export const childEnv = (nodePath: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
	const env: NodeJS.ProcessEnv = {...process.env};
	for (const key of STRIPPED_ENV) delete env[key];
	for (const key of Object.keys(env)) {
		if (key.startsWith('npm_lifecycle') || key.startsWith('npm_package')) delete env[key];
	}
	env.PATH = [path.dirname(nodePath), env.PATH ?? ''].filter(Boolean).join(path.delimiter);
	env.npm_config_update_notifier = 'false';
	env.npm_config_fund = 'false';
	env.npm_config_audit = 'false';
	env.NO_UPDATE_NOTIFIER = '1';
	env.FORCE_COLOR = '0';
	env.CI = '1';
	return {...env, ...extra};
};

export const probeToolchain = async (config: ResolvedConfig): Promise<Toolchain> => {
	const nodePath = resolveNodePath(config);
	const env = childEnv(nodePath);
	const nodeDisplay = config.node ? config.node : 'node (service runtime)';
	let node: NodeInfo;
	const nodeProbe = await execQuick(
		nodePath,
		['-e', 'process.stdout.write(JSON.stringify({v:process.version,abi:process.versions.modules,p:process.platform,a:process.arch}))'],
		{env},
	);
	if (nodeProbe.ok) {
		try {
			const parsed = JSON.parse(nodeProbe.stdout) as {v: string; abi: string; p: string; a: string};
			node = {status: 'available', command: nodeDisplay, version: parsed.v, abi: parsed.abi, platform: parsed.p, arch: parsed.a};
		} catch {
			node = {status: 'failed', command: nodeDisplay, error: 'unexpected output from node'};
		}
	} else {
		node = {
			status: nodeProbe.code === 'ENOENT' || nodeProbe.code === 'EACCES' ? 'missing' : 'failed',
			command: nodeDisplay,
			error: String(nodeProbe.code ?? 'failed'),
		};
	}

	const npmPath = resolveNpmPath(config, nodePath);
	let npm: ToolStatus;
	const npmDisplay = config.npm ? config.npm : 'npm';
	if (!npmPath) {
		npm = {status: 'missing', command: npmDisplay, error: 'npm not found'};
	} else if (node.status !== 'available') {
		npm = {status: 'failed', command: npmDisplay, error: 'node is not available'};
	} else {
		const npmProbe = await execQuick(npmPath, ['--version'], {env, cwd: os.tmpdir()});
		npm = npmProbe.ok
			? {status: 'available', command: npmDisplay, version: npmProbe.stdout.trim()}
			: {
					status: npmProbe.code === 'ENOENT' || npmProbe.code === 'EACCES' ? 'missing' : 'failed',
					command: npmDisplay,
					error: String(npmProbe.code ?? 'failed'),
				};
	}
	return {nodePath, npmPath: npmPath ?? '', node, npm, env};
};

export const requireToolchain = (tc: Toolchain) => {
	if (tc.node.status !== 'available' || tc.npm.status !== 'available') {
		throw new ToolError('TOOLCHAIN_UNAVAILABLE', 'Node.js or npm is not usable on the server', {
			node: tc.node,
			npm: tc.npm,
		});
	}
};

/** Darwin/Linux kernel major version, e.g. `24` for macOS 15. */
export const osMajor = () => os.release().split('.')[0];
