import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {ToolError, isNodeError} from './errors.js';
import {isStrictlyWithin} from './fs-utils.js';
import {MARKER_FILE} from './workspace.js';

export type CleanupResult = {
	status: 'cleaned' | 'partial' | 'nothing_to_clean';
	removed: string[];
	reclaimedBytes: number;
	failures: {path: string; error: string}[];
};

const PROJECT_ID_RE = /^[A-Za-z0-9_-]+-[0-9a-f]{12}$/;

/**
 * Deletes `.remotion-mcp/cache/projects/<projectId>/` and nothing else. Symlinks are
 * removed as links, never followed. `reclaimedBytes` sums logical sizes of regular files
 * that were actually unlinked; it is an estimate, not the filesystem's net free space.
 */
export const cleanProjectCache = async ({
	projectsCacheDir,
	projectId,
	displayPrefix,
}: {
	projectsCacheDir: string;
	projectId: string;
	/** Client-facing prefix, e.g. `.remotion-mcp/cache/projects/<id>`. */
	displayPrefix: string;
}): Promise<CleanupResult> => {
	if (!PROJECT_ID_RE.test(projectId)) {
		throw new ToolError('INVALID_ARGUMENT', 'Invalid project id', {projectId});
	}
	const target = path.join(projectsCacheDir, projectId);
	const realRoot = fs.realpathSync(projectsCacheDir);
	let st: fs.Stats;
	try {
		st = await fsp.lstat(target);
	} catch (err) {
		if (isNodeError(err, 'ENOENT')) return {status: 'nothing_to_clean', removed: [], reclaimedBytes: 0, failures: []};
		throw err;
	}
	if (st.isSymbolicLink() || !st.isDirectory() || !isStrictlyWithin(fs.realpathSync(target), realRoot)) {
		throw new ToolError('INTERNAL_ERROR', 'Project cache directory is not a plain directory inside the managed cache', {projectId});
	}

	const failures: {path: string; error: string}[] = [];
	let reclaimedBytes = 0;
	const display = (abs: string) => {
		const rel = path.relative(target, abs).split(path.sep).join('/');
		return rel ? `${displayPrefix}/${rel}` : displayPrefix;
	};

	// Invalidate workspaces first so an interrupted cleanup never leaves a "ready" install.
	// Only through real directories: a symlinked workspaces/ or key must never lead outside.
	const isRealDir = async (p: string) => (await fsp.lstat(p).catch(() => null))?.isDirectory() === true;
	const workspacesDir = path.join(target, 'workspaces');
	for (const key of (await isRealDir(workspacesDir)) ? await fsp.readdir(workspacesDir) : []) {
		if (!(await isRealDir(path.join(workspacesDir, key)))) continue;
		const marker = path.join(workspacesDir, key, MARKER_FILE);
		try {
			const mst = await fsp.lstat(marker);
			await fsp.unlink(marker);
			if (mst.isFile()) reclaimedBytes += mst.size;
		} catch (err) {
			if (!isNodeError(err, 'ENOENT')) failures.push({path: display(marker), error: isNodeError(err) ? err.code! : String(err)});
		}
	}

	/** Returns true when `p` no longer exists. */
	const removeTree = async (p: string): Promise<boolean> => {
		let s: fs.Stats;
		try {
			s = await fsp.lstat(p);
		} catch (err) {
			if (isNodeError(err, 'ENOENT')) return true;
			failures.push({path: display(p), error: isNodeError(err) ? err.code! : String(err)});
			return false;
		}
		if (s.isDirectory()) {
			let entries: string[];
			try {
				entries = await fsp.readdir(p);
			} catch (err) {
				failures.push({path: display(p), error: isNodeError(err) ? err.code! : String(err)});
				return false;
			}
			let allGone = true;
			for (const e of entries) {
				if (!(await removeTree(path.join(p, e)))) allGone = false;
			}
			if (!allGone) return false;
			try {
				await fsp.rmdir(p);
				return true;
			} catch (err) {
				failures.push({path: display(p), error: isNodeError(err) ? err.code! : String(err)});
				return false;
			}
		}
		try {
			await fsp.unlink(p);
			if (s.isFile()) reclaimedBytes += s.size;
			return true;
		} catch (err) {
			if (isNodeError(err, 'ENOENT')) return true;
			failures.push({path: display(p), error: isNodeError(err) ? err.code! : String(err)});
			return false;
		}
	};

	const removed: string[] = [];
	const groups = await fsp.readdir(target);
	let hadContent = false;
	for (const group of groups) {
		const groupAbs = path.join(target, group);
		const gst = await fsp.lstat(groupAbs).catch(() => null);
		if (gst?.isDirectory()) {
			for (const item of await fsp.readdir(groupAbs).catch(() => [] as string[])) {
				hadContent = true;
				if (await removeTree(path.join(groupAbs, item))) removed.push(display(path.join(groupAbs, item)));
			}
			await fsp.rmdir(groupAbs).catch(() => undefined);
		} else {
			hadContent = true;
			if (await removeTree(groupAbs)) removed.push(display(groupAbs));
		}
	}
	if (failures.length === 0) {
		await fsp.rmdir(target).catch((err) => {
			if (!isNodeError(err, 'ENOENT')) failures.push({path: displayPrefix, error: isNodeError(err) ? err.code! : String(err)});
		});
	}
	if (failures.length > 0) return {status: 'partial', removed, reclaimedBytes, failures};
	if (!hadContent && reclaimedBytes === 0) return {status: 'nothing_to_clean', removed: [], reclaimedBytes: 0, failures: []};
	return {status: 'cleaned', removed, reclaimedBytes, failures};
};
