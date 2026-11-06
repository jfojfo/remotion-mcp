import fs from 'node:fs';
import path from 'node:path';
import {readJsonFile, writeJsonAtomic} from './fs-utils.js';
import type {Redactor} from './redact.js';

type LogMeta = {baseOffset: number};

export type LogChunk = {
	/** Redacted text starting at `cursor`. */
	text: string;
	/** Absolute byte cursor the returned text starts at (may be > requested if older bytes were dropped). */
	cursor: number;
	/** Pass this back to continue reading. */
	nextCursor: number;
	/** True when bytes before `cursor` were discarded because of the size cap. */
	truncatedBefore: boolean;
	/** True when more text is available after `nextCursor`. */
	hasMore: boolean;
};

/**
 * Per-job log with absolute byte cursors. When the file exceeds the cap the oldest half
 * is dropped and `baseOffset` advances, so cursors stay valid and monotonic.
 */
export class JobLog {
	private readonly file: string;
	private readonly metaFile: string;
	private meta: LogMeta;

	constructor(
		logsDir: string,
		readonly jobId: string,
		private readonly maxBytes: number,
		private readonly redactor: () => Redactor,
	) {
		this.file = path.join(logsDir, `${jobId}.log`);
		this.metaFile = path.join(logsDir, `${jobId}.log.json`);
		this.meta = readJsonFile<LogMeta>(this.metaFile) ?? {baseOffset: 0};
	}

	append(line: string) {
		const text = this.redactor().apply(line).replace(/\s+$/, '');
		if (text === '') return;
		const stamped = `${new Date().toISOString()} ${text}\n`;
		fs.appendFileSync(this.file, stamped, {mode: 0o600});
		this.rotateIfNeeded();
	}

	private size(): number {
		try {
			return fs.statSync(this.file).size;
		} catch {
			return 0;
		}
	}

	private rotateIfNeeded() {
		const size = this.size();
		if (size <= this.maxBytes) return;
		const keep = Math.floor(this.maxBytes / 2);
		const buf = fs.readFileSync(this.file);
		let start = buf.length - keep;
		// Cut on a line boundary so readers never see half a line.
		const nl = buf.indexOf(0x0a, start);
		if (nl !== -1 && nl + 1 < buf.length) start = nl + 1;
		const kept = buf.subarray(start);
		const tmp = this.file + '.tmp';
		fs.writeFileSync(tmp, kept, {mode: 0o600});
		fs.renameSync(tmp, this.file);
		this.meta = {baseOffset: this.meta.baseOffset + start};
		writeJsonAtomic(this.metaFile, this.meta);
	}

	read(cursor = 0, maxBytes = 64 * 1024): LogChunk {
		this.meta = readJsonFile<LogMeta>(this.metaFile) ?? this.meta;
		const base = this.meta.baseOffset;
		const size = this.size();
		const end = base + size;
		const truncatedBefore = cursor < base;
		const from = Math.min(Math.max(cursor, base), end);
		const length = Math.min(maxBytes, end - from);
		let text = '';
		let next = from;
		if (length > 0) {
			const fd = fs.openSync(this.file, 'r');
			try {
				const buf = Buffer.alloc(length);
				const read = fs.readSync(fd, buf, 0, length, from - base);
				let slice = buf.subarray(0, read);
				// Only return whole lines unless a single line exceeds maxBytes.
				const lastNl = slice.lastIndexOf(0x0a);
				if (lastNl !== -1 && from + read < end) slice = slice.subarray(0, lastNl + 1);
				text = slice.toString('utf8');
				next = from + slice.length;
			} finally {
				fs.closeSync(fd);
			}
		}
		return {text, cursor: from, nextCursor: next, truncatedBefore, hasMore: next < end};
	}

	/** Last lines, used for error details. */
	tail(maxLines = 30): string[] {
		const {text} = this.read(Math.max(this.meta.baseOffset, this.meta.baseOffset + this.size() - 16 * 1024), 16 * 1024);
		return text.split('\n').filter(Boolean).slice(-maxLines);
	}
}

/** Keeps at most `maxJobLogs` job logs, deleting the oldest by modification time. */
export const pruneLogs = (logsDir: string, maxJobLogs: number, keep: Set<string>) => {
	let entries: {name: string; mtime: number}[] = [];
	try {
		entries = fs
			.readdirSync(logsDir)
			.filter((n) => n.endsWith('.log'))
			.map((name) => ({name, mtime: fs.statSync(path.join(logsDir, name)).mtimeMs}));
	} catch {
		return;
	}
	if (entries.length <= maxJobLogs) return;
	entries.sort((a, b) => a.mtime - b.mtime);
	for (const {name} of entries.slice(0, entries.length - maxJobLogs)) {
		const jobId = name.slice(0, -'.log'.length);
		if (keep.has(jobId)) continue;
		fs.rmSync(path.join(logsDir, name), {force: true});
		fs.rmSync(path.join(logsDir, `${name}.json`), {force: true});
	}
};
