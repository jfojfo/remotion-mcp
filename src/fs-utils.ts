import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {Transform} from 'node:stream';

/** True when `child` equals `parent` or is located below it (pure path comparison). */
export const isWithin = (child: string, parent: string): boolean => {
	const rel = path.relative(parent, child);
	return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
};

export const isStrictlyWithin = (child: string, parent: string): boolean =>
	isWithin(child, parent) && path.relative(parent, child) !== '';

/** realpath of the longest existing prefix, with the missing tail appended. */
export const realpathOrResolve = (p: string): string => {
	const abs = path.resolve(p);
	const missing: string[] = [];
	let current = abs;
	for (;;) {
		try {
			const real = fs.realpathSync(current);
			return missing.length ? path.join(real, ...missing.reverse()) : real;
		} catch {
			const parent = path.dirname(current);
			if (parent === current) return abs;
			missing.push(path.basename(current));
			current = parent;
		}
	}
};

export const pathExists = async (p: string): Promise<boolean> => {
	try {
		await fsp.lstat(p);
		return true;
	} catch {
		return false;
	}
};

/** Write JSON through a temp file + fsync + rename so readers never see half a record. */
export const writeJsonAtomic = (file: string, value: unknown) => {
	const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
	const fd = fs.openSync(tmp, 'w', 0o600);
	try {
		fs.writeSync(fd, JSON.stringify(value, null, 2) + '\n');
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
	fs.renameSync(tmp, file);
};

export const readJsonFile = <T>(file: string): T | null => {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
	} catch {
		return null;
	}
};

export const sha256File = async (file: string): Promise<{sha256: string; bytes: number}> => {
	const hash = crypto.createHash('sha256');
	let bytes = 0;
	const stream = fs.createReadStream(file);
	for await (const chunk of stream) {
		hash.update(chunk as Buffer);
		bytes += (chunk as Buffer).length;
	}
	return {sha256: hash.digest('hex'), bytes};
};

/** Copy a file while hashing the bytes that were read. The destination is fsynced. */
export const copyFileHashed = async (
	src: string,
	dest: string,
	{flags = 'wx', mode = 0o644}: {flags?: string; mode?: number} = {},
): Promise<{sha256: string; bytes: number}> => {
	const hash = crypto.createHash('sha256');
	let bytes = 0;
	const tap = new Transform({
		transform(chunk: Buffer, _enc, cb) {
			hash.update(chunk);
			bytes += chunk.length;
			cb(null, chunk);
		},
	});
	const out = fs.createWriteStream(dest, {flags, mode});
	await pipeline(fs.createReadStream(src), tap, out);
	const fd = await fsp.open(dest, 'r');
	try {
		await fd.sync();
	} finally {
		await fd.close();
	}
	return {sha256: hash.digest('hex'), bytes};
};

export const fsyncDir = async (dir: string) => {
	try {
		const fd = await fsp.open(dir, 'r');
		try {
			await fd.sync();
		} finally {
			await fd.close();
		}
	} catch {
		// Not all filesystems allow fsync on directories (e.g. some network shares).
	}
};

/** Sum of regular-file sizes under `dir`, never following symlinks. */
export const treeSize = async (dir: string): Promise<number> => {
	let total = 0;
	const walk = async (p: string) => {
		let st: fs.Stats;
		try {
			st = await fsp.lstat(p);
		} catch {
			return;
		}
		if (st.isDirectory()) {
			let entries: string[] = [];
			try {
				entries = await fsp.readdir(p);
			} catch {
				return;
			}
			for (const e of entries) await walk(path.join(p, e));
		} else if (st.isFile()) {
			total += st.size;
		}
	};
	await walk(dir);
	return total;
};

export const removeTreeQuiet = async (p: string) => {
	await fsp.rm(p, {recursive: true, force: true, maxRetries: 2}).catch(() => undefined);
};
