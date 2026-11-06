import fsp from 'node:fs/promises';
import path from 'node:path';
import type {OpContext} from './context.js';
import {ToolError, isNodeError} from './errors.js';
import {copyFileHashed, fsyncDir, sha256File} from './fs-utils.js';
import {formatProjectPath, prepareOutputDir} from './paths.js';
import type {Artifact, PublishRecord} from './store.js';
import type {MediaMetadata} from './verify.js';

export const partialNameFor = (outputRel: string, jobId: string) => {
	const dir = path.posix.dirname(outputRel);
	return `${dir}/.${path.posix.basename(outputRel)}.${jobId}.partial`;
};

export const outputExists = async (projectAbs: string, outputRel: string) => {
	try {
		await fsp.lstat(path.join(projectAbs, outputRel));
		return true;
	} catch {
		return false;
	}
};

const writeFailure = (err: unknown, output: string) => {
	const code = isNodeError(err) ? err.code : undefined;
	return new ToolError('OUTPUT_WRITE_FAILED', code === 'ENOSPC' ? 'Not enough space in the shared output directory' : 'Writing to the shared output directory failed', {
		output,
		reason: code ?? (err as Error).message,
	});
};

/** Atomically places `partial` at `target` without ever replacing an existing file. */
const commitNoClobber = async (partialAbs: string, targetAbs: string) => {
	try {
		await fsp.link(partialAbs, targetAbs);
		// The target is complete at this point; a leftover temp name is only cosmetic.
		await fsp.unlink(partialAbs).catch(() => undefined);
		return;
	} catch (err) {
		if (isNodeError(err, 'EEXIST')) throw err;
		if (!isNodeError(err) || !['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS', 'EMLINK'].includes(err.code!)) throw err;
	}
	// Shares without hard links: check-then-rename inside the per-output lock.
	try {
		await fsp.lstat(targetAbs);
		const e = new Error('target exists') as NodeJS.ErrnoException;
		e.code = 'EEXIST';
		throw e;
	} catch (err) {
		if (!isNodeError(err, 'ENOENT')) throw err;
	}
	await fsp.rename(partialAbs, targetAbs);
};

/**
 * Delivers a verified artifact: copy into a hidden temp file next to the target, re-hash
 * that copy, then commit with a same-directory link/rename. The final name only appears
 * with complete content. `beforeCommit` runs last and may veto (cancellation).
 */
export const publishArtifact = async ({
	jobId,
	projectAbs,
	project,
	outputRel,
	sourceFile,
	media,
	ctx,
	recordPublishing,
	beforeCommit,
}: {
	jobId: string;
	projectAbs: string;
	project: string;
	outputRel: string;
	sourceFile: string;
	media: MediaMetadata;
	ctx: OpContext;
	recordPublishing: (rec: PublishRecord | null) => void;
	beforeCommit: () => void;
}): Promise<Artifact> => {
	ctx.progress('publish', {step: 'copy', ratio: 0});
	const source = await sha256File(sourceFile);
	const dirAbs = await prepareOutputDir(projectAbs, outputRel);
	const targetAbs = path.join(projectAbs, outputRel);
	if (await outputExists(projectAbs, outputRel)) {
		throw new ToolError('OUTPUT_EXISTS', 'The output file already exists; choose another name', {output: outputRel});
	}
	const partialRel = partialNameFor(outputRel, jobId);
	const partialAbs = path.join(projectAbs, partialRel);
	recordPublishing({
		output: outputRel,
		partial: partialRel,
		sha256: source.sha256,
		bytes: source.bytes,
		media,
		startedAt: new Date().toISOString(),
	});
	let committed = false;
	try {
		try {
			await copyFileHashed(sourceFile, partialAbs, {flags: 'wx', mode: 0o644});
		} catch (err) {
			throw writeFailure(err, outputRel);
		}
		ctx.progress('publish', {step: 'verify copy', ratio: 0.6});
		const shared = await sha256File(partialAbs);
		if (shared.sha256 !== source.sha256 || shared.bytes !== source.bytes) {
			throw new ToolError('PUBLISH_VERIFY_FAILED', 'The copy in the shared directory does not match the verified artifact', {
				output: outputRel,
				expected: source.sha256,
				actual: shared.sha256,
			});
		}
		beforeCommit();
		try {
			await commitNoClobber(partialAbs, targetAbs);
		} catch (err) {
			if (isNodeError(err, 'EEXIST')) {
				throw new ToolError('OUTPUT_EXISTS', 'The output file appeared while publishing; the existing file was left untouched', {output: outputRel});
			}
			throw writeFailure(err, outputRel);
		}
		committed = true;
		await fsyncDir(dirAbs);
		ctx.progress('publish', {step: 'commit', ratio: 1});
		return {
			path: formatProjectPath(project, outputRel),
			output: outputRel,
			bytes: source.bytes,
			sha256: source.sha256,
			media,
			publishedAt: new Date().toISOString(),
		};
	} finally {
		if (!committed) {
			await fsp.unlink(partialAbs).catch(() => undefined);
		}
	}
};
