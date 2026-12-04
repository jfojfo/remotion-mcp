import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {ResolvedConfig} from './config.js';
import type {OpContext} from './context.js';
import {ToolError} from './errors.js';
import {readJsonFile, removeTreeQuiet, writeJsonAtomic} from './fs-utils.js';
import {runManaged} from './process.js';
import type {Snapshot} from './snapshot.js';
import {osMajor, type Toolchain} from './toolchain.js';

export const MARKER_FILE = '.remotion-mcp-env.json';
const KEEP_IN_WORKSPACE = new Set(['node_modules', MARKER_FILE]);
export const REQUIRED_PACKAGES = ['remotion', '@remotion/cli', 'react', 'react-dom'] as const;

export type EnvironmentDescriptor = {
	manifestDigest: string;
	lockDigest: string;
	platform: string;
	arch: string;
	osMajor: string;
	nodeAbi: string;
	npmVersion: string;
};

export type InstalledVersions = {
	remotion: string;
	cli: string;
	react: string;
	reactDom: string;
	/** Every installed `@remotion/*` package and its version. */
	remotionPackages: Record<string, string>;
};

export type WorkspaceMarker = {
	complete: true;
	environmentKey: string;
	descriptor: EnvironmentDescriptor;
	installedAt: string;
	versions: InstalledVersions;
};

export const describeEnvironment = (snapshot: Snapshot, tc: Toolchain): EnvironmentDescriptor => ({
	manifestDigest: snapshot.manifestDigest,
	lockDigest: snapshot.lockDigest,
	platform: tc.node.platform ?? process.platform,
	arch: tc.node.arch ?? process.arch,
	osMajor: osMajor(),
	nodeAbi: tc.node.abi ?? 'unknown',
	npmVersion: tc.npm.version ?? 'unknown',
});

export const environmentKeyFor = (d: EnvironmentDescriptor) =>
	crypto
		.createHash('sha256')
		.update(JSON.stringify([d.manifestDigest, d.lockDigest, d.platform, d.arch, d.osMajor, d.nodeAbi, d.npmVersion]))
		.digest('hex')
		.slice(0, 16);

export const projectCacheDir = (config: ResolvedConfig, projectId: string) =>
	path.join(config.storage.projectsCacheDir, projectId);
export const workspaceDir = (config: ResolvedConfig, projectId: string, key: string) =>
	path.join(projectCacheDir(config, projectId), 'workspaces', key);
export const opTmpDir = (config: ResolvedConfig, projectId: string, opId: string) =>
	path.join(projectCacheDir(config, projectId), 'tmp', opId);

export const remotionCliScript = (ws: string) => path.join(ws, 'node_modules', '@remotion', 'cli', 'remotion-cli.js');

/** A workspace counts as installed only with a complete marker for exactly this key. */
export const readReadyMarker = (ws: string, key: string): WorkspaceMarker | null => {
	const marker = readJsonFile<WorkspaceMarker>(path.join(ws, MARKER_FILE));
	if (!marker || marker.complete !== true || marker.environmentKey !== key) return null;
	if (!fs.existsSync(remotionCliScript(ws))) return null;
	return marker;
};

/** Replace the workspace sources with the snapshot, keeping node_modules and the marker. */
export const syncSource = async (snapshotDir: string, ws: string) => {
	await fsp.mkdir(ws, {recursive: true});
	for (const name of await fsp.readdir(ws)) {
		if (KEEP_IN_WORKSPACE.has(name)) continue;
		await fsp.rm(path.join(ws, name), {recursive: true, force: true});
	}
	for (const name of await fsp.readdir(snapshotDir)) {
		if (KEEP_IN_WORKSPACE.has(name)) continue;
		await fsp.rename(path.join(snapshotDir, name), path.join(ws, name));
	}
};

const classifyInstallFailure = (lines: string[]) => {
	const text = lines.join('\n');
	if (/can only install packages when your package\.json and package-lock\.json|are in sync|Missing: .* from lock file|Invalid: lock file/i.test(text)) {
		return 'lock_mismatch';
	}
	if (/EBADPLATFORM|Unsupported platform|notsup/i.test(text)) return 'platform_unsupported';
	if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|network|socket hang up|getaddrinfo/i.test(text)) {
		return 'network';
	}
	if (/ENOSPC/.test(text)) return 'disk_full';
	return 'npm_failed';
};

const readPkgVersion = (ws: string, name: string): string | null => {
	const pkg = readJsonFile<{version?: string}>(path.join(ws, 'node_modules', ...name.split('/'), 'package.json'));
	return pkg?.version ?? null;
};

const declaredDependencies = (pkg: Record<string, unknown>) => {
	const declared = new Map<string, string>();
	for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
		const deps = pkg[field];
		if (deps && typeof deps === 'object') {
			for (const [k, v] of Object.entries(deps as Record<string, string>)) declared.set(k, String(v));
		}
	}
	return declared;
};

/** Checks that the project declares and installed one consistent Remotion version. */
export const verifyRemotionPackages = (ws: string, pkg: Record<string, unknown>): {versions: InstalledVersions} => {
	const declared = declaredDependencies(pkg);
	const missingDeclared = REQUIRED_PACKAGES.filter((p) => !declared.has(p));
	if (missingDeclared.length) {
		throw new ToolError('PROJECT_DEPENDENCY_MISSING', 'package.json must declare remotion, @remotion/cli, react and react-dom', {
			missing: missingDeclared,
		});
	}
	const installed: Record<string, string | null> = {};
	for (const p of REQUIRED_PACKAGES) installed[p] = readPkgVersion(ws, p);
	const notInstalled = REQUIRED_PACKAGES.filter((p) => !installed[p]);
	if (notInstalled.length) {
		throw new ToolError('PROJECT_DEPENDENCY_MISSING', 'Required packages are not installed in the server workspace', {missing: notInstalled});
	}
	const remotionVersion = installed.remotion!;
	const remotionPackages: Record<string, string> = {remotion: remotionVersion};
	const scopeDir = path.join(ws, 'node_modules', '@remotion');
	for (const name of fs.existsSync(scopeDir) ? fs.readdirSync(scopeDir) : []) {
		const v = readPkgVersion(ws, `@remotion/${name}`);
		if (v) remotionPackages[`@remotion/${name}`] = v;
	}
	const mismatched = Object.entries(remotionPackages)
		.filter(([, v]) => v !== remotionVersion)
		.map(([name, version]) => ({name, version}));
	if (mismatched.length) {
		throw new ToolError('REMOTION_VERSION_MISMATCH', `All Remotion packages must have the same version as remotion@${remotionVersion}`, {
			expected: remotionVersion,
			mismatched,
		});
	}
	return {
		versions: {
			remotion: remotionVersion,
			cli: installed['@remotion/cli']!,
			react: installed.react!,
			reactDom: installed['react-dom']!,
			remotionPackages,
		},
	};
};

/** Imports of packages that are not declared in package.json (work only by hoisting luck). */
export const findUndeclaredImports = async (ws: string, files: string[], pkg: Record<string, unknown>) => {
	const declared = declaredDependencies(pkg);
	const builtins = new Set(['react/jsx-runtime']);
	const found = new Set<string>();
	const importRe = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;
	for (const rel of files) {
		if (!/\.(tsx?|jsx?|mjs|cjs)$/.test(rel) || !rel.startsWith('src/')) continue;
		const text = await fsp.readFile(path.join(ws, rel), 'utf8').catch(() => '');
		for (const m of text.matchAll(importRe)) {
			const spec = m[1] ?? m[2] ?? m[3];
			if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:') || builtins.has(spec)) continue;
			const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
			if (!declared.has(name)) found.add(name);
		}
	}
	return [...found].sort();
};

export type PrepareWorkspaceResult = {
	workspace: string;
	environmentKey: string;
	descriptor: EnvironmentDescriptor;
	dependenciesReused: boolean;
	marker: WorkspaceMarker;
	warnings: string[];
};

/**
 * Brings the workspace for `key` to "sources = snapshot, dependencies installed".
 * Dependencies are reused when a complete marker for the same key exists; otherwise the
 * workspace is rebuilt from scratch with `npm ci` and the marker is written last.
 */
export const prepareWorkspace = async ({
	config,
	projectId,
	snapshot,
	toolchain,
	ctx,
}: {
	config: ResolvedConfig;
	projectId: string;
	snapshot: Snapshot;
	toolchain: Toolchain;
	ctx: OpContext;
}): Promise<PrepareWorkspaceResult> => {
	const descriptor = describeEnvironment(snapshot, toolchain);
	const key = environmentKeyFor(descriptor);
	const ws = workspaceDir(config, projectId, key);
	ctx.addRedactionRules([{from: ws, to: ''}]);
	const existing = readReadyMarker(ws, key);

	if (existing) {
		ctx.progress('install', {step: 'reuse', ratio: 0});
		ctx.log(`Reusing installed dependencies for environment ${key}`);
		await syncSource(snapshot.dir, ws);
		const {versions} = verifyRemotionPackages(ws, snapshot.packageJson);
		const warnings = await undeclaredWarnings(ws, snapshot);
		await checkPlatformBinaries({ws, toolchain, ctx});
		ctx.progress('install', {step: 'reuse', ratio: 1});
		return {workspace: ws, environmentKey: key, descriptor, dependenciesReused: true, marker: {...existing, versions}, warnings};
	}

	// Anything here without a complete marker is an interrupted or stale install.
	await removeTreeQuiet(ws);
	await fsp.mkdir(ws, {recursive: true});
	await syncSource(snapshot.dir, ws);

	ctx.progress('install', {step: 'npm ci', ratio: 0});
	ctx.log(`Installing dependencies with npm ci (environment ${key})`);
	const npmLines: string[] = [];
	const outcome = await runManaged({
		command: toolchain.npmPath,
		args: ['ci', '--no-audit', '--no-fund', '--include=dev', '--include=optional', '--loglevel=http'],
		cwd: ws,
		env: toolchain.env,
		timeoutMs: config.timeouts.installMs,
		label: 'npm ci',
		signal: ctx.signal,
		onLine: (line) => {
			// npm can print only "Exit handler never called" at its default log level.
			// Keep the fetch failure code without retaining registry URLs or successful requests.
			if (/^npm http/.test(line)) {
				const failure = /attempt \d+ failed with ([A-Z][A-Z0-9_]+)/.exec(line);
				if (!failure) return;
				line = `npm error fetch failed with ${failure[1]}`;
			}
			ctx.log(line);
			if (line.trim()) npmLines.push(line);
			if (npmLines.length > 2000) npmLines.splice(0, 1000);
		},
		onSpawn: (r) => ctx.trackProcess(r),
		onExit: () => ctx.trackProcess(null),
	});
	if (outcome.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled during dependency installation');
	if (outcome.timedOut) {
		throw new ToolError('OPERATION_TIMEOUT', 'npm ci did not finish in time', {phase: 'install', timeoutMs: config.timeouts.installMs});
	}
	if (outcome.exitCode !== 0) {
		const errors = npmLines.filter((l) => /^npm (error|ERR!)/.test(l) && !/^npm (error|ERR!)\s*$/.test(l));
		throw new ToolError('DEPENDENCY_INSTALL_FAILED', 'npm ci failed on the server; the environment is not ready', {
			reason: classifyInstallFailure(npmLines),
			exitCode: outcome.exitCode,
			diagnostics: errors.slice(0, 12).map(ctx.redact),
			log: npmLines.slice(-30).map(ctx.redact),
		});
	}
	ctx.progress('install', {step: 'verify packages', ratio: 0.9});
	const {versions} = verifyRemotionPackages(ws, snapshot.packageJson);
	const warnings = await undeclaredWarnings(ws, snapshot);
	await checkPlatformBinaries({ws, toolchain, ctx});

	const marker: WorkspaceMarker = {
		complete: true,
		environmentKey: key,
		descriptor,
		installedAt: new Date().toISOString(),
		versions,
	};
	writeJsonAtomic(path.join(ws, MARKER_FILE), marker);
	ctx.progress('install', {step: 'npm ci', ratio: 1});
	return {workspace: ws, environmentKey: key, descriptor, dependenciesReused: false, marker, warnings};
};

const undeclaredWarnings = async (ws: string, snapshot: Snapshot) => {
	const undeclared = await findUndeclaredImports(ws, snapshot.files.map((f) => f.path), snapshot.packageJson);
	return undeclared.map((name) => `Source imports "${name}" which is not declared in package.json`);
};

/** Starts the platform ffprobe shipped with the project's Remotion to prove the platform binary runs. */
export const checkPlatformBinaries = async ({ws, toolchain, ctx}: {ws: string; toolchain: Toolchain; ctx: OpContext}) => {
	const lines: string[] = [];
	const outcome = await runManaged({
		command: toolchain.nodePath,
		args: [remotionCliScript(ws), 'ffprobe', '-version'],
		cwd: ws,
		env: toolchain.env,
		timeoutMs: 60_000,
		label: 'remotion ffprobe',
		signal: ctx.signal,
		onLine: (line) => {
			lines.push(line);
			ctx.log(line);
		},
		onSpawn: (r) => ctx.trackProcess(r),
		onExit: () => ctx.trackProcess(null),
	});
	if (outcome.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');
	if (outcome.exitCode !== 0 || !lines.some((l) => /ffprobe version/i.test(l))) {
		const configError = lines.find(line => /tsconfig\.json/i.test(line) && /missing|not found|cannot|could not|ENOENT|does not exist/i.test(line));
		if (configError) throw new ToolError('PROJECT_CONFIG_INVALID', 'The Remotion CLI could not load the TypeScript configuration', {
			phase: 'install', diagnostics: [ctx.redact(configError)], log: lines.slice(-30).map(ctx.redact),
		});
		throw new ToolError('PLATFORM_BINARY_FAILED', "The project's Remotion platform binaries cannot run on this server", {
			exitCode: outcome.exitCode,
			log: lines.slice(-20).map(ctx.redact),
		});
	}
};

/**
 * For checks/renders: dependencies must already be prepared for exactly this snapshot's
 * environment. Never installs implicitly.
 */
export const requireReadyWorkspace = ({
	config,
	projectId,
	snapshot,
	toolchain,
}: {
	config: ResolvedConfig;
	projectId: string;
	snapshot: Snapshot;
	toolchain: Toolchain;
}) => {
	const descriptor = describeEnvironment(snapshot, toolchain);
	const key = environmentKeyFor(descriptor);
	const ws = workspaceDir(config, projectId, key);
	const marker = readReadyMarker(ws, key);
	if (!marker) {
		const workspacesRoot = path.join(projectCacheDir(config, projectId), 'workspaces');
		const others = fs.existsSync(workspacesRoot) ? fs.readdirSync(workspacesRoot) : [];
		throw new ToolError('PROJECT_NOT_READY', 'Dependencies are not prepared for the current package.json/package-lock.json and server runtime; call prepare_project first', {
			environmentKey: key,
			reason: others.length ? 'dependency manifest, lock file or runtime changed since the last prepare_project' : 'project was never prepared (or its cache was cleaned)',
		});
	}
	return {workspace: ws, environmentKey: key, descriptor, marker};
};
