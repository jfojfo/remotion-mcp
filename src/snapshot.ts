import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {ToolError, isNodeError} from './errors.js';
import {copyFileHashed} from './fs-utils.js';

/** Never copied into the server workspace, at any depth. */
const IGNORED_ANYWHERE = new Set([
	'node_modules',
	'.git',
	'.remotion',
	'.remotion-mcp',
	'.DS_Store',
	'Thumbs.db',
	'desktop.ini',
	'.Spotlight-V100',
	'.Trashes',
	'.fseventsd',
	'.TemporaryItems',
	'__MACOSX',
	'.cache',
	'.turbo',
	'.parcel-cache',
]);

/** Ignored only at the project root: previous deliverables and build output. */
const IGNORED_AT_ROOT = new Set(['out', 'build', 'dist', '.npm', '.idea', '.vscode']);

export const isIgnored = (rel: string, name: string) => {
	if (IGNORED_ANYWHERE.has(name)) return true;
	// AppleDouble resource forks created on SMB/exFAT shares.
	if (name.startsWith('._')) return true;
	if (!rel.includes('/') && IGNORED_AT_ROOT.has(name)) return true;
	return false;
};

/** The HTTP upload contract uses the same exclusion rules as snapshots. */
export const snapshotExclusions = () => ({
	anyDepth: [...IGNORED_ANYWHERE],
	projectRoot: [...IGNORED_AT_ROOT],
	filenamePrefixes: ['._'],
});

export type SnapshotFile = {path: string; size: number; sha256: string};

export type Snapshot = {
	dir: string;
	/** Digest of the full input (paths, sizes and content). Reported as `projectVersion`. */
	digest: string;
	files: SnapshotFile[];
	totalBytes: number;
	packageJson: Record<string, unknown>;
	manifestDigest: string;
	lockDigest: string;
};

type Entry = {rel: string; abs: string; size: number; mtimeMs: number; ino: number};

const listTree = async (root: string, limits: {maxFiles: number; maxBytes: number}): Promise<Entry[]> => {
	const out: Entry[] = [];
	let total = 0;
	const walk = async (absDir: string, relDir: string) => {
		const entries = await fsp.readdir(absDir, {withFileTypes: true});
		for (const dirent of entries) {
			const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
			if (isIgnored(rel, dirent.name)) continue;
			const abs = path.join(absDir, dirent.name);
			const st = await fsp.lstat(abs);
			if (st.isSymbolicLink()) {
				throw new ToolError('SNAPSHOT_SYMLINK_UNSUPPORTED', 'Symbolic links are not supported in the project input', {path: rel});
			}
			if (st.isDirectory()) {
				await walk(abs, rel);
			} else if (st.isFile()) {
				out.push({rel, abs, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino});
				total += st.size;
				if (out.length > limits.maxFiles) {
					throw new ToolError('SNAPSHOT_TOO_LARGE', 'Project has too many files to snapshot', {maxFiles: limits.maxFiles});
				}
				if (total > limits.maxBytes) {
					throw new ToolError('SNAPSHOT_TOO_LARGE', 'Project input is too large to snapshot', {maxBytes: limits.maxBytes});
				}
			} else {
				throw new ToolError('SNAPSHOT_UNSUPPORTED_FILE', 'Only regular files and directories are supported', {path: rel});
			}
		}
	};
	await walk(root, '');
	return out;
};

const sourceChanged = (rel: string, reason: string) =>
	new ToolError('SOURCE_CHANGED', 'The shared project changed while it was being copied; retry once writing has finished', {
		path: rel,
		reason,
	});

const LOCAL_SPEC = /^(file:|link:|workspace:|portal:|\.{0,2}\/|~\/)/;
const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** Rejects dependencies that live outside the project (or need a workspace/link protocol). */
export const checkLocalDependencies = (pkg: Record<string, unknown>, lock: Record<string, unknown> | null) => {
	const offending: {name: string; spec: string; field: string}[] = [];
	for (const field of DEP_FIELDS) {
		const deps = pkg[field];
		if (!deps || typeof deps !== 'object') continue;
		for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
			if (typeof spec !== 'string' || !LOCAL_SPEC.test(spec)) continue;
			if (spec.startsWith('link:') || spec.startsWith('workspace:') || spec.startsWith('portal:') || spec.startsWith('~/') || spec.startsWith('/')) {
				offending.push({name, spec, field});
				continue;
			}
			const target = spec.startsWith('file:') ? spec.slice(5) : spec;
			const normalized = path.posix.normalize(target);
			if (normalized.startsWith('..') || path.posix.isAbsolute(normalized)) {
				offending.push({name, spec, field});
			}
		}
	}
	if (pkg.workspaces !== undefined) {
		offending.push({name: '(workspaces)', spec: JSON.stringify(pkg.workspaces), field: 'workspaces'});
	}
	const packages = lock && typeof lock.packages === 'object' && lock.packages ? (lock.packages as Record<string, Record<string, unknown>>) : {};
	for (const [key, meta] of Object.entries(packages)) {
		const resolved = typeof meta?.resolved === 'string' ? meta.resolved : '';
		if (key.startsWith('../') || key.startsWith('/') || resolved.startsWith('file:..') || (meta?.link === true && resolved.startsWith('..'))) {
			offending.push({name: key, spec: resolved || 'link', field: 'package-lock.json'});
		}
	}
	if (offending.length > 0) {
		throw new ToolError('UNSUPPORTED_LOCAL_DEPENDENCY', 'Dependencies outside the project (file:/link:/workspace:) are not supported', {
			dependencies: offending,
		});
	}
};

/**
 * Copies the shared project into `destDir`, hashing every byte that was read. Any
 * change observed during the copy fails with SOURCE_CHANGED instead of mixing versions.
 * The shared project is only read.
 */
export const takeSnapshot = async ({
	projectAbs,
	destDir,
	limits,
	signal,
}: {
	projectAbs: string;
	destDir: string;
	limits: {maxFiles: number; maxBytes: number};
	signal?: AbortSignal;
}): Promise<Snapshot> => {
	const before = await listTree(projectAbs, limits);
	const names = new Set(before.map((e) => e.rel));
	if (!names.has('package.json')) {
		throw new ToolError('PROJECT_MANIFEST_REQUIRED', 'package.json is missing at the project root');
	}
	if (!names.has('package-lock.json')) {
		throw new ToolError('PROJECT_LOCK_REQUIRED', 'package-lock.json is required; run "npm install" on the authoring side and commit the lock file', {
			found: ['yarn.lock', 'pnpm-lock.yaml', 'bun.lockb'].filter((n) => names.has(n)),
		});
	}

	await fsp.mkdir(destDir, {recursive: true});
	const files: SnapshotFile[] = [];
	const createdDirs = new Set<string>();
	for (const entry of before.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))) {
		if (signal?.aborted) throw new ToolError('JOB_CANCELLED', 'Cancelled');
		const dest = path.join(destDir, entry.rel);
		const parent = path.dirname(dest);
		if (!createdDirs.has(parent)) {
			await fsp.mkdir(parent, {recursive: true});
			createdDirs.add(parent);
		}
		let copied: {sha256: string; bytes: number};
		try {
			copied = await copyFileHashed(entry.abs, dest, {mode: 0o644});
		} catch (err) {
			if (isNodeError(err, 'ENOENT')) throw sourceChanged(entry.rel, 'removed during copy');
			throw err;
		}
		let after: fs.Stats;
		try {
			after = await fsp.lstat(entry.abs);
		} catch {
			throw sourceChanged(entry.rel, 'removed during copy');
		}
		if (
			copied.bytes !== entry.size ||
			after.size !== entry.size ||
			after.mtimeMs !== entry.mtimeMs ||
			after.ino !== entry.ino ||
			!after.isFile()
		) {
			throw sourceChanged(entry.rel, 'modified during copy');
		}
		files.push({path: entry.rel, size: copied.bytes, sha256: copied.sha256});
	}

	// Second listing: files added or removed while copying also invalidate the snapshot.
	const afterList = await listTree(projectAbs, limits);
	if (afterList.length !== before.length) {
		const beforeSet = new Set(before.map((e) => e.rel));
		const diff = afterList.find((e) => !beforeSet.has(e.rel));
		throw sourceChanged(diff?.rel ?? '(unknown)', 'files were added or removed during copy');
	}
	const beforeMap = new Map(before.map((e) => [e.rel, e]));
	for (const e of afterList) {
		const prev = beforeMap.get(e.rel);
		if (!prev) throw sourceChanged(e.rel, 'added during copy');
		if (prev.size !== e.size || prev.mtimeMs !== e.mtimeMs || prev.ino !== e.ino) {
			throw sourceChanged(e.rel, 'modified during copy');
		}
	}

	const digest = crypto.createHash('sha256');
	for (const f of files) digest.update(`${f.path}\0${f.size}\0${f.sha256}\n`);
	const byPath = new Map(files.map((f) => [f.path, f]));

	let packageJson: Record<string, unknown>;
	try {
		packageJson = JSON.parse(await fsp.readFile(path.join(destDir, 'package.json'), 'utf8')) as Record<string, unknown>;
	} catch (err) {
		throw new ToolError('PROJECT_MANIFEST_REQUIRED', 'package.json is not valid JSON', {reason: (err as Error).message});
	}
	let lock: Record<string, unknown>;
	try {
		lock = JSON.parse(await fsp.readFile(path.join(destDir, 'package-lock.json'), 'utf8')) as Record<string, unknown>;
	} catch (err) {
		throw new ToolError('PROJECT_LOCK_REQUIRED', 'package-lock.json is not valid JSON', {reason: (err as Error).message});
	}
	checkLocalDependencies(packageJson, lock);

	return {
		dir: destDir,
		digest: digest.digest('hex'),
		files,
		totalBytes: files.reduce((n, f) => n + f.size, 0),
		packageJson,
		manifestDigest: byPath.get('package.json')!.sha256,
		lockDigest: byPath.get('package-lock.json')!.sha256,
	};
};

export const assertEntryInSnapshot = (snapshot: Snapshot, entry: string) => {
	if (!snapshot.files.some((f) => f.path.normalize('NFC') === entry.normalize('NFC'))) {
		throw new ToolError('ENTRY_NOT_FOUND', 'Entry file not found in the project', {entry});
	}
};
