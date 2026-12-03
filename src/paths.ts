import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {homeRelativeToAbsolute} from './config.js';
import {ToolError, isNodeError} from './errors.js';
import {isStrictlyWithin, isWithin} from './fs-utils.js';

export type ProjectRef = {
	/** Canonical Home-relative path, e.g. `~/work/project/demo` (NFC). */
	project: string;
	/** Absolute path on this machine. Never returned to clients. */
	absPath: string;
	/** Home-relative root that admitted the project. */
	root: string;
	projectId: string;
};

const badSegment = (s: string) =>
	s === '' || s === '.' || s === '..' || /[\x00-\x1f\x7f]/.test(s) || s.includes('\\');

/**
 * Stable ID derived only from the canonical Home-relative path, so client and server
 * (with different Home directories) compute the same value.
 */
export const projectIdFor = (homeRelative: string): string => {
	const canonical = homeRelative.normalize('NFC');
	const base = path.posix.basename(canonical);
	const slug = base.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'project';
	const hash = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 12);
	return `${slug}-${hash}`;
};

/** Parse `~/work/project/xxx` without touching the filesystem. */
export const parseProjectPath = (
	input: unknown,
	{allowedRoots, homeDir}: {allowedRoots: string[]; homeDir: string},
): ProjectRef => {
	if (typeof input !== 'string' || input.trim() === '') {
		throw new ToolError('PROJECT_PATH_INVALID', 'project must be a non-empty string such as "~/work/project/demo"');
	}
	if (input.startsWith('/')) {
		throw new ToolError('PROJECT_PATH_INVALID', 'Absolute project paths are not accepted; use the Home-relative form "~/work/project/<name>"', {project: input});
	}
	if (input.startsWith('~') && !input.startsWith('~/')) {
		throw new ToolError('PROJECT_PATH_INVALID', 'Paths of other users ("~user") are not accepted; use "~/..."', {project: input});
	}
	if (!input.startsWith('~/')) {
		throw new ToolError('PROJECT_PATH_INVALID', 'project must start with "~/"', {project: input});
	}
	const rest = input.slice(2).replace(/\/+$/, '');
	const segments = rest.split('/');
	if (rest === '' || segments.some(badSegment)) {
		throw new ToolError('PROJECT_PATH_INVALID', 'project path contains empty, ".", ".." or invalid segments', {project: input});
	}
	const canonical = ('~/' + segments.join('/')).normalize('NFC');
	const root = allowedRoots.find((r) => canonical.startsWith(r + '/'));
	if (!root) {
		throw new ToolError('PROJECT_PATH_NOT_ALLOWED', 'project is not inside an allowed shared root', {
			project: canonical,
			allowedRoots,
		});
	}
	return {
		project: canonical,
		// Keep the caller's byte form for filesystem access; IDs and display use NFC.
		absPath: homeRelativeToAbsolute('~/' + segments.join('/'), homeDir),
		root,
		projectId: projectIdFor(canonical),
	};
};

/** Verifies the project exists as a directory and does not escape its root via symlinks. */
export const assertProjectOnDisk = async (ref: ProjectRef, homeDir: string) => {
	let real: string;
	try {
		real = await fsp.realpath(ref.absPath);
	} catch (err) {
		throw new ToolError('PROJECT_NOT_FOUND', 'Shared project directory does not exist on the server', {
			project: ref.project,
			reason: isNodeError(err) ? err.code : 'unknown',
		});
	}
	const rootAbs = path.isAbsolute(ref.root) ? ref.root : homeRelativeToAbsolute(ref.root, homeDir);
	let realRoot = rootAbs;
	try {
		realRoot = await fsp.realpath(rootAbs);
	} catch {
		// root vanished between calls; the project check below fails anyway
	}
	if (!isStrictlyWithin(real, realRoot)) {
		throw new ToolError('PROJECT_PATH_NOT_ALLOWED', 'project resolves (via symlink) outside its allowed root', {
			project: ref.project,
			root: ref.root,
		});
	}
	const st = await fsp.stat(real);
	if (!st.isDirectory()) {
		throw new ToolError('PROJECT_NOT_FOUND', 'project path is not a directory', {project: ref.project});
	}
};

/** Validate a project-relative POSIX path such as `src/index.ts`. */
export const parseRelativePath = (input: unknown, field: string): string => {
	if (typeof input !== 'string' || input.trim() === '') {
		throw new ToolError('INVALID_ARGUMENT', `${field} must be a non-empty project-relative path`, {field});
	}
	if (input.startsWith('/') || input.startsWith('~')) {
		throw new ToolError('INVALID_ARGUMENT', `${field} must be relative to the project root`, {field, value: input});
	}
	const segments = input.split('/');
	if (segments.some(badSegment)) {
		throw new ToolError('INVALID_ARGUMENT', `${field} contains empty, ".", ".." or invalid segments`, {field, value: input});
	}
	return segments.join('/').normalize('NFC');
};

export const parseOutputPath = (input: unknown, extension: '.mp4' | '.png' | '.mov' | '.wav'): string => {
	let rel: string;
	try {
		rel = parseRelativePath(input, 'output');
	} catch (err) {
		throw new ToolError('OUTPUT_PATH_INVALID', (err as ToolError).message, {output: input});
	}
	const segments = rel.split('/');
	if (segments[0] !== 'out' || segments.length < 2) {
		throw new ToolError('OUTPUT_PATH_INVALID', 'output must be inside the project "out/" directory, e.g. "out/final.mp4"', {output: rel});
	}
	const base = segments[segments.length - 1];
	if (path.posix.extname(base).toLowerCase() !== extension) {
		throw new ToolError('OUTPUT_PATH_INVALID', `output must end with ${extension}`, {output: rel});
	}
	if (base.startsWith('.')) {
		throw new ToolError('OUTPUT_PATH_INVALID', 'output file name must not start with "."', {output: rel});
	}
	return rel;
};

/**
 * Ensures every existing component of `out/...` is a real directory (no symlinks) and
 * creates the missing ones. Returns the absolute output directory.
 */
export const prepareOutputDir = async (projectAbs: string, outputRel: string): Promise<string> => {
	const dirSegments = outputRel.split('/').slice(0, -1);
	let current = projectAbs;
	for (const seg of dirSegments) {
		current = path.join(current, seg);
		let st: fs.Stats | null = null;
		try {
			st = await fsp.lstat(current);
		} catch (err) {
			if (!isNodeError(err, 'ENOENT')) throw err;
		}
		if (st === null) {
			try {
				await fsp.mkdir(current);
			} catch (err) {
				if (!isNodeError(err, 'EEXIST')) {
					throw new ToolError('OUTPUT_WRITE_FAILED', 'Cannot create output directory', {
						output: outputRel,
						reason: isNodeError(err) ? err.code : String(err),
					});
				}
			}
			st = await fsp.lstat(current);
		}
		if (st.isSymbolicLink()) {
			throw new ToolError('OUTPUT_PATH_INVALID', 'output directory must not be a symbolic link', {output: outputRel});
		}
		if (!st.isDirectory()) {
			throw new ToolError('OUTPUT_PATH_INVALID', 'output parent path is not a directory', {output: outputRel});
		}
	}
	const realProject = await fsp.realpath(projectAbs);
	const realDir = await fsp.realpath(current);
	if (!isWithin(realDir, realProject)) {
		throw new ToolError('OUTPUT_PATH_INVALID', 'output directory escapes the project', {output: outputRel});
	}
	return current;
};

/** Client-facing artifact path: `~/work/project/demo/out/final.mp4`. */
export const formatProjectPath = (project: string, rel: string) => `${project}/${rel}`;
