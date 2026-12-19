import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {isWithin, realpathOrResolve} from './fs-utils.js';

export const RUNTIME_DIR_NAME = '.remotion-mcp';

export type Timeouts = {
	/** npm ci inside the server workspace. */
	installMs: number;
	/** Managed browser download + launch probe. */
	browserMs: number;
	/** Remotion bundle step. */
	bundleMs: number;
	/** Whole synchronous list_compositions call (snapshot + bundle + query). */
	compositionsMs: number;
	/** Still render step. */
	stillMs: number;
	/** Video render step. */
	renderMs: number;
	/** Media verification (ffprobe + full decode). */
	verifyMs: number;
};

export type ServerConfig = {
	host: string;
	port: number;
	/** Home-relative shared project roots, e.g. `~/work/project`. */
	allowedRoots: string[];
	/** Browser origins that may call the endpoint. Requests without Origin are allowed. */
	allowedOrigins: string[];
	/** Explicit Node binary for project subprocesses; defaults to the server's own Node. */
	node: string;
	/** Explicit npm binary; defaults to the npm next to the Node binary or on PATH. */
	npm: string;
	/** Configured browser. `null` means the managed browser in `.remotion-mcp/cache/browsers/`. */
	browserExecutable: string | null;
	maxConcurrentJobs: number;
	/** Remotion `--concurrency` per render job (frames in parallel); `null` uses Remotion's default. */
	renderConcurrency: number | null;
	timeouts: Timeouts;
	logs: {maxBytesPerJob: number; maxJobLogs: number};
	snapshot: {maxFiles: number; maxBytes: number};
	defaultDelivery: 'download' | 'shared';
	/** `retentionHours: 0` keeps new artifacts until deleted manually. */
	artifacts: {retentionHours: number; maxBytes: number; maxConcurrentDownloads: number};
	/** Uploaded revisions unused for `retentionHours` are deleted; 0 disables expiry. */
	uploads: {maxStoredBytes: number; retentionHours: number};
	/** Project caches (workspaces, dependencies) unused for `retentionHours` are deleted; over `maxBytes` the least recently used go first. 0 disables either rule. */
	cache: {retentionHours: number; maxBytes: number};
};

/** Paths fixed once at startup; they never follow a child process' cwd. */
export type StoragePaths = {
	baseDir: string;
	runtimeDir: string;
	cacheDir: string;
	dataDir: string;
	projectsCacheDir: string;
	browsersDir: string;
	stateDir: string;
	jobsDir: string;
	projectsStateDir: string;
	logsDir: string;
	artifactsDir: string;
	artifactStateDir: string;
	uploadsDir: string;
	uploadedProjectsDir: string;
	configFile: string;
};

export type ResolvedConfig = ServerConfig & {
	homeDir: string;
	storage: StoragePaths;
	/** Never logged or returned. */
	token: string;
	tokenSource: 'env' | 'file';
};

export class ConfigError extends Error {
	readonly fields: {field: string; message: string}[];
	constructor(fields: {field: string; message: string}[]) {
		super(
			'Invalid configuration:\n' + fields.map((f) => `  - ${f.field}: ${f.message}`).join('\n'),
		);
		this.name = 'ConfigError';
		this.fields = fields;
	}
}

const DEFAULTS: ServerConfig = {
	host: '127.0.0.1',
	port: 9005,
	allowedRoots: ['~/work/project'],
	allowedOrigins: [],
	node: '',
	npm: '',
	browserExecutable: null,
	maxConcurrentJobs: 1,
	renderConcurrency: null,
	timeouts: {
		installMs: 15 * 60_000,
		browserMs: 15 * 60_000,
		bundleMs: 5 * 60_000,
		compositionsMs: 3 * 60_000,
		stillMs: 5 * 60_000,
		renderMs: 60 * 60_000,
		verifyMs: 10 * 60_000,
	},
	logs: {maxBytesPerJob: 1024 * 1024, maxJobLogs: 200},
	snapshot: {maxFiles: 20_000, maxBytes: 2 * 1024 * 1024 * 1024},
	defaultDelivery: 'download',
	artifacts: {retentionHours: 168, maxBytes: 20 * 1024 ** 3, maxConcurrentDownloads: 4},
	uploads: {maxStoredBytes: 20 * 1024 ** 3, retentionHours: 168},
	cache: {retentionHours: 72, maxBytes: 20 * 1024 ** 3},
};

export const storagePathsFor = (baseDir: string, {configFile}: {configFile?: string} = {}): StoragePaths => {
	const runtimeDir = path.join(baseDir, RUNTIME_DIR_NAME);
	const cacheDir = path.join(runtimeDir, 'cache');
	const dataDir = path.join(runtimeDir, 'data');
	const stateDir = path.join(dataDir, 'state');
	return {
		baseDir,
		runtimeDir,
		cacheDir,
		dataDir,
		projectsCacheDir: path.join(cacheDir, 'projects'),
		browsersDir: path.join(cacheDir, 'browsers'),
		stateDir,
		jobsDir: path.join(stateDir, 'jobs'),
		projectsStateDir: path.join(stateDir, 'projects'),
		logsDir: path.join(dataDir, 'logs'),
		artifactsDir: path.join(baseDir, 'artifacts'),
		artifactStateDir: path.join(stateDir, 'artifacts'),
		uploadsDir: path.join(dataDir, 'uploads'),
		uploadedProjectsDir: path.join(dataDir, 'projects'),
		configFile: configFile ?? path.join(dataDir, 'config.json'),
	};
};

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === 'object' && v !== null && !Array.isArray(v);

type Env = Record<string, string | undefined>;

/**
 * Load and validate configuration. `baseDir` is the service working directory (or the
 * install directory); runtime state/cache lives in `<baseDir>/.remotion-mcp/`,
 * and downloadable files live in `<baseDir>/artifacts/`. `configFile` and `defaultTokenFile` place config.json and the
 * token next to the launcher in an installed release.
 */
export const loadConfig = ({
	baseDir,
	configFile,
	defaultTokenFile,
	env = process.env,
	homeDir = os.homedir(),
}: {
	baseDir: string;
	configFile?: string;
	defaultTokenFile?: string;
	env?: Env;
	homeDir?: string;
}): ResolvedConfig => {
	const absBase = path.resolve(baseDir);
	const storage = storagePathsFor(absBase, {configFile: configFile && path.resolve(absBase, configFile)});
	const errors: {field: string; message: string}[] = [];

	let fileConfig: Record<string, unknown> = {};
	if (fs.existsSync(storage.configFile)) {
		try {
			const parsed: unknown = JSON.parse(fs.readFileSync(storage.configFile, 'utf8'));
			if (!isPlainObject(parsed)) {
				errors.push({field: 'config.json', message: 'must contain a JSON object'});
			} else {
				fileConfig = parsed;
			}
		} catch (err) {
			errors.push({field: 'config.json', message: `cannot parse: ${(err as Error).message}`});
		}
	}

	const known = new Set([...Object.keys(DEFAULTS), 'tokenFile', '$schema', 'comment']);
	for (const key of Object.keys(fileConfig)) {
		if (!known.has(key)) {
			errors.push({field: key, message: 'unknown configuration field'});
		}
	}

	const pick = <K extends keyof ServerConfig>(key: K): unknown =>
		fileConfig[key] === undefined ? DEFAULTS[key] : fileConfig[key];

	// host
	const host = env.REMOTION_MCP_HOST || pick('host');
	if (typeof host !== 'string' || host.trim() === '') {
		errors.push({field: 'host', message: 'must be a non-empty string'});
	}

	// port
	const rawPort = env.REMOTION_MCP_PORT || pick('port');
	const port = typeof rawPort === 'string' && /^\d+$/.test(rawPort) ? Number(rawPort) : rawPort;
	if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
		errors.push({field: 'port', message: `must be an integer between 0 and 65535, got ${JSON.stringify(rawPort)}`});
	}

	// allowedRoots
	const allowedRoots = pick('allowedRoots');
	const normalizedRoots: string[] = [];
	if (!Array.isArray(allowedRoots)) {
		errors.push({field: 'allowedRoots', message: 'must be an array of "~/..." paths (empty disables legacy shared projects)'});
	} else {
		for (const root of allowedRoots) {
			const normalized = typeof root === 'string' ? normalizeHomeRelativeRoot(root) : null;
			if (!normalized) {
				errors.push({
					field: 'allowedRoots',
					message: `${JSON.stringify(root)} must be a Home-relative path such as "~/work/project"`,
				});
			} else {
				normalizedRoots.push(normalized);
			}
		}
	}

	// allowedOrigins
	const allowedOrigins = pick('allowedOrigins');
	if (!Array.isArray(allowedOrigins) || allowedOrigins.some((o) => typeof o !== 'string')) {
		errors.push({field: 'allowedOrigins', message: 'must be an array of origin strings'});
	}

	// node / npm
	const node = pick('node');
	const npm = pick('npm');
	if (typeof node !== 'string') errors.push({field: 'node', message: 'must be a string path'});
	if (typeof npm !== 'string') errors.push({field: 'npm', message: 'must be a string path'});

	// browser
	const browserExecutable = pick('browserExecutable');
	if (browserExecutable !== null && (typeof browserExecutable !== 'string' || !path.isAbsolute(browserExecutable))) {
		errors.push({field: 'browserExecutable', message: 'must be null (managed browser) or an absolute path'});
	}

	// concurrency
	const maxConcurrentJobs = pick('maxConcurrentJobs');
	if (typeof maxConcurrentJobs !== 'number' || !Number.isInteger(maxConcurrentJobs) || maxConcurrentJobs < 1) {
		errors.push({field: 'maxConcurrentJobs', message: `must be a positive integer, got ${JSON.stringify(maxConcurrentJobs)}`});
	}
	const renderConcurrency = pick('renderConcurrency');
	if (
		renderConcurrency !== null &&
		(typeof renderConcurrency !== 'number' || !Number.isInteger(renderConcurrency) || renderConcurrency < 1)
	) {
		errors.push({field: 'renderConcurrency', message: 'must be null or a positive integer'});
	}

	// timeouts
	const timeouts = {...DEFAULTS.timeouts};
	const rawTimeouts = fileConfig.timeouts;
	if (rawTimeouts !== undefined) {
		if (!isPlainObject(rawTimeouts)) {
			errors.push({field: 'timeouts', message: 'must be an object'});
		} else {
			for (const [key, value] of Object.entries(rawTimeouts)) {
				if (!(key in timeouts)) {
					errors.push({field: `timeouts.${key}`, message: 'unknown timeout'});
				} else if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
					errors.push({field: `timeouts.${key}`, message: 'must be a positive integer (milliseconds)'});
				} else {
					timeouts[key as keyof Timeouts] = value;
				}
			}
		}
	}

	const logs = {...DEFAULTS.logs};
	const rawLogs = fileConfig.logs;
	if (rawLogs !== undefined) {
		if (!isPlainObject(rawLogs)) {
			errors.push({field: 'logs', message: 'must be an object'});
		} else {
			for (const [key, value] of Object.entries(rawLogs)) {
				if (!(key in logs)) {
					errors.push({field: `logs.${key}`, message: 'unknown field'});
				} else if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
					errors.push({field: `logs.${key}`, message: 'must be a positive integer'});
				} else {
					logs[key as keyof typeof logs] = value;
				}
			}
		}
	}

	const snapshot = {...DEFAULTS.snapshot};
	const rawSnapshot = fileConfig.snapshot;
	if (rawSnapshot !== undefined) {
		if (!isPlainObject(rawSnapshot)) {
			errors.push({field: 'snapshot', message: 'must be an object'});
		} else {
			for (const [key, value] of Object.entries(rawSnapshot)) {
				if (!(key in snapshot)) {
					errors.push({field: `snapshot.${key}`, message: 'unknown field'});
				} else if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
					errors.push({field: `snapshot.${key}`, message: 'must be a positive integer'});
				} else {
					snapshot[key as keyof typeof snapshot] = value;
				}
			}
		}
	}

	const defaultDelivery = pick('defaultDelivery');
	if (defaultDelivery !== 'download' && defaultDelivery !== 'shared') errors.push({field: 'defaultDelivery', message: 'must be download or shared'});
	/** Numeric sections; keys listed in `zeroAllowed` accept 0 (= rule disabled). */
	const numericSection = <T extends Record<string, number>>(name: string, defaults: T, zeroAllowed: (keyof T)[]): T => {
		const out = {...defaults};
		const raw = fileConfig[name];
		if (raw === undefined) return out;
		if (!isPlainObject(raw)) {
			errors.push({field: name, message: 'must be an object'});
			return out;
		}
		for (const [key, value] of Object.entries(raw)) {
			const min = zeroAllowed.includes(key) ? 0 : 1;
			if (!Object.hasOwn(out, key)) errors.push({field: `${name}.${key}`, message: 'unknown field'});
			else if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) errors.push({field: `${name}.${key}`, message: min ? 'must be a positive safe integer' : 'must be a non-negative safe integer (0 disables)'});
			else (out as Record<string, number>)[key] = value;
		}
		return out;
	};
	const artifacts = numericSection('artifacts', DEFAULTS.artifacts, ['retentionHours']);
	const uploads = numericSection('uploads', DEFAULTS.uploads, ['retentionHours']);
	const cache = numericSection('cache', DEFAULTS.cache, ['retentionHours', 'maxBytes']);
	for (const [name, value] of [['artifacts', artifacts.retentionHours], ['uploads', uploads.retentionHours], ['cache', cache.retentionHours]] as const) {
		if (value > 87600) errors.push({field: `${name}.retentionHours`, message: 'must not exceed 87600 hours'});
	}

	// The runtime directory must stay private to the server: never inside a shared project root.
	const realRuntime = path.join(realpathOrResolve(absBase), RUNTIME_DIR_NAME);
	for (const root of normalizedRoots) {
		const absRoot = homeRelativeToAbsolute(root, homeDir);
		const realRoot = realpathOrResolve(absRoot);
		if (isWithin(realRuntime, realRoot) || isWithin(storage.runtimeDir, absRoot) || isWithin(realpathOrResolve(storage.artifactsDir), realRoot)) {
			errors.push({
				field: 'workingDirectory',
				message: `runtime data directory ${RUNTIME_DIR_NAME}/ or artifacts/ would be inside the shared project root ${root}; start the service from a directory private to the server`,
			});
		}
	}

	// token
	let token = '';
	let tokenSource: 'env' | 'file' = 'env';
	const tokenFile = env.REMOTION_MCP_TOKEN_FILE ?? fileConfig.tokenFile ?? defaultTokenFile;
	if (env.REMOTION_MCP_TOKEN !== undefined && env.REMOTION_MCP_TOKEN !== '') {
		token = env.REMOTION_MCP_TOKEN;
	} else if (typeof tokenFile === 'string' && tokenFile !== '') {
		tokenSource = 'file';
		const absTokenFile = path.resolve(absBase, tokenFile.startsWith('~/') ? path.join(homeDir, tokenFile.slice(2)) : tokenFile);
		try {
			const st = fs.statSync(absTokenFile);
			if ((st.mode & 0o077) !== 0) {
				errors.push({field: 'tokenFile', message: 'token file must not be readable by group or others (chmod 600)'});
			}
			token = fs.readFileSync(absTokenFile, 'utf8').trim();
		} catch (err) {
			errors.push({field: 'tokenFile', message: `cannot read token file: ${(err as NodeJS.ErrnoException).code ?? 'error'}`});
		}
	} else if (tokenFile !== undefined && tokenFile !== null && typeof tokenFile !== 'string') {
		errors.push({field: 'tokenFile', message: 'must be a string path'});
	}
	if (token === '' && !errors.some((e) => e.field === 'tokenFile')) {
		errors.push({field: 'token', message: 'set REMOTION_MCP_TOKEN or tokenFile; the service never runs unauthenticated'});
	} else if (token !== '' && token.length < 16) {
		errors.push({field: 'token', message: 'must be at least 16 characters'});
	}

	if (errors.length > 0) {
		throw new ConfigError(errors);
	}

	return {
		host: host as string,
		port: port as number,
		allowedRoots: normalizedRoots,
		allowedOrigins: allowedOrigins as string[],
		node: node as string,
		npm: npm as string,
		browserExecutable: browserExecutable as string | null,
		maxConcurrentJobs: maxConcurrentJobs as number,
		renderConcurrency: renderConcurrency as number | null,
		timeouts,
		logs,
		snapshot,
		defaultDelivery: defaultDelivery as 'download' | 'shared',
		artifacts,
		uploads,
		cache,
		homeDir,
		storage,
		token,
		tokenSource,
	};
};

/** `~/work/project/` → `~/work/project`; rejects anything that is not a clean `~/...` path. */
export const normalizeHomeRelativeRoot = (input: string): string | null => {
	if (!input.startsWith('~/')) return null;
	const rest = input.slice(2).replace(/\/+$/, '');
	if (rest === '') return null;
	const segments = rest.split('/');
	if (segments.some((s) => s === '' || s === '.' || s === '..' || s.includes('\0') || s.includes('\\'))) {
		return null;
	}
	return '~/' + segments.join('/').normalize('NFC');
};

export const homeRelativeToAbsolute = (homeRelative: string, homeDir: string): string => {
	return path.join(homeDir, homeRelative.slice(2));
};

/** Creates the runtime layout below `.remotion-mcp/` and a default config.json if none exists. */
export const ensureStorageLayout = (storage: StoragePaths) => {
	for (const dir of [
		storage.runtimeDir,
		storage.cacheDir,
		storage.projectsCacheDir,
		storage.browsersDir,
		storage.dataDir,
		storage.stateDir,
		storage.jobsDir,
		storage.projectsStateDir,
		storage.logsDir,
		storage.artifactsDir,
		storage.artifactStateDir,
		storage.uploadsDir,
		storage.uploadedProjectsDir,
	]) {
		fs.mkdirSync(dir, {recursive: true, mode: 0o700});
		if ([storage.artifactsDir, storage.uploadsDir, storage.uploadedProjectsDir, storage.artifactStateDir].includes(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new ConfigError([{field: 'storage', message: 'Transfer storage directories must not be symlinks'}]);
	}
	// Cache cleanup deletes whole trees below the cache: it must not resolve into (or contain)
	// sources, state or artifacts, e.g. through a symlinked cache/ or cache/projects/.
	const real = (p: string) => fs.realpathSync(p);
	const overlaps = (a: string, b: string) => isWithin(a, b) || isWithin(b, a);
	const cacheReal = real(storage.projectsCacheDir);
	const protectedDirs = [storage.dataDir, storage.stateDir, storage.jobsDir, storage.projectsStateDir, storage.logsDir, storage.artifactStateDir, storage.uploadsDir, storage.uploadedProjectsDir, storage.artifactsDir, storage.browsersDir];
	if (protectedDirs.some(dir => overlaps(cacheReal, real(dir)))) {
		throw new ConfigError([{field: 'storage', message: 'The project cache directory must not overlap the data or artifact directories (check for symlinks)'}]);
	}
	const ignore = path.join(storage.runtimeDir, '.gitignore');
	if (!fs.existsSync(ignore)) {
		fs.writeFileSync(ignore, '# Server-private Remotion MCP runtime data\n*\n');
	}
	if (!fs.existsSync(storage.configFile)) {
		const example = {
			comment: 'Remotion MCP server configuration. The token is read from REMOTION_MCP_TOKEN or tokenFile.',
			host: DEFAULTS.host,
			port: DEFAULTS.port,
			allowedRoots: DEFAULTS.allowedRoots,
			maxConcurrentJobs: DEFAULTS.maxConcurrentJobs,
			browserExecutable: DEFAULTS.browserExecutable,
		};
		fs.writeFileSync(storage.configFile, JSON.stringify(example, null, 2) + '\n', {mode: 0o600});
	}
};
