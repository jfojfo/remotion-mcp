import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import type {ToolError} from '../../src/errors.js';
import {takeSnapshot} from '../../src/snapshot.js';
import {copyFixture, makeSandbox} from '../helpers/harness.js';

const limits = {maxFiles: 50_000, maxBytes: 1024 * 1024 * 1024};

const treeDigest = (dir: string) => {
	const h = crypto.createHash('sha256');
	const walk = (p: string, rel: string) => {
		for (const e of fs.readdirSync(p, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
			const abs = path.join(p, e.name);
			const r = `${rel}/${e.name}`;
			const st = fs.lstatSync(abs);
			h.update(`${r}|${st.mode}|${st.mtimeMs}|`);
			if (e.isDirectory()) walk(abs, r);
			else if (e.isFile()) h.update(fs.readFileSync(abs));
			else if (e.isSymbolicLink()) h.update(fs.readlinkSync(abs));
		}
	};
	walk(dir, '');
	return h.digest('hex');
};

const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

const setupProject = (label: string) => {
	const sb = makeSandbox(label);
	const dir = sb.projectAbs('demo');
	copyFixture('basic', dir);
	return {sb, dir, dest: path.join(sb.root, 'snapshot')};
};

const codeOf = async (p: Promise<unknown>) => {
	try {
		await p;
	} catch (err) {
		return (err as ToolError).code;
	}
	return 'OK';
};

describe('F06 project snapshot', () => {
	it('F06: excludes Linux dependencies, VCS, previous outputs and platform caches; content digests match', async () => {
		const {dir, dest} = setupProject('f06-ignore');
		fs.mkdirSync(path.join(dir, 'node_modules', '@remotion', 'compositor-linux-x64-gnu'), {recursive: true});
		fs.writeFileSync(path.join(dir, 'node_modules', 'LINUX-DEPENDENCY-MARKER'), 'linux');
		fs.writeFileSync(path.join(dir, 'node_modules', '@remotion', 'compositor-linux-x64-gnu', 'remotion'), 'ELF');
		fs.mkdirSync(path.join(dir, '.git'), {recursive: true});
		fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main');
		fs.mkdirSync(path.join(dir, 'out'), {recursive: true});
		fs.writeFileSync(path.join(dir, 'out', 'old.mp4'), 'previous deliverable');
		fs.writeFileSync(path.join(dir, '.DS_Store'), 'x');
		fs.writeFileSync(path.join(dir, 'src', '._Root.tsx'), 'appledouble');
		fs.mkdirSync(path.join(dir, 'src', 'node_modules'), {recursive: true});
		fs.writeFileSync(path.join(dir, 'src', 'node_modules', 'nested'), 'x');
		fs.mkdirSync(path.join(dir, '.remotion'), {recursive: true});
		fs.writeFileSync(path.join(dir, '.remotion', 'cache'), 'x');

		const before = treeDigest(dir);
		const snap = await takeSnapshot({projectAbs: dir, destDir: dest, limits});
		const paths = snap.files.map((f) => f.path);
		for (const banned of ['node_modules', '.git', 'out/', '.DS_Store', '._Root', '.remotion/']) {
			expect(paths.some((p) => p.includes(banned)), banned).toBe(false);
		}
		expect(fs.existsSync(path.join(dest, 'node_modules'))).toBe(false);
		for (const f of ['src/Root.tsx', 'public/DejaVuSans.ttf', 'public/tone.wav', 'package-lock.json']) {
			const entry = snap.files.find((x) => x.path === f)!;
			expect(entry, f).toBeDefined();
			expect(entry.sha256).toBe(sha(path.join(dir, f)));
			expect(sha(path.join(dest, f))).toBe(entry.sha256);
		}
		// Shared input is only read.
		expect(treeDigest(dir)).toBe(before);
	});

	it('F06: a locked snapshot does not change when the shared source changes afterwards', async () => {
		const {dir, dest} = setupProject('f06-lock');
		const snap = await takeSnapshot({projectAbs: dir, destDir: dest, limits});
		const rootBefore = sha(path.join(dest, 'src/Root.tsx'));
		fs.appendFileSync(path.join(dir, 'src/Root.tsx'), '\n// edited on Linux later\n');
		expect(sha(path.join(dest, 'src/Root.tsx'))).toBe(rootBefore);
		const again = await takeSnapshot({projectAbs: dir, destDir: path.join(dest, '..', 'snapshot2'), limits});
		expect(again.digest).not.toBe(snap.digest);
	});

	it('F06: changes during the copy fail with SOURCE_CHANGED', async () => {
		const {dir, dest} = setupProject('f06-changed');
		const many = path.join(dir, 'src', 'generated');
		fs.mkdirSync(many, {recursive: true});
		for (let i = 0; i < 1500; i++) fs.writeFileSync(path.join(many, `f${i}.ts`), `export const v${i} = ${i};\n`);
		let n = 0;
		const writer = setInterval(() => {
			fs.appendFileSync(path.join(dir, 'src', 'Root.tsx'), `// ${n++}\n`);
			fs.appendFileSync(path.join(many, 'f1499.ts'), `// ${n}\n`);
		}, 2);
		try {
			expect(await codeOf(takeSnapshot({projectAbs: dir, destDir: dest, limits}))).toBe('SOURCE_CHANGED');
		} finally {
			clearInterval(writer);
		}
	});

	it('F06: symlinks are rejected explicitly', async () => {
		const {dir, dest} = setupProject('f06-symlink');
		fs.symlinkSync('../package.json', path.join(dir, 'src', 'link.json'));
		const code = await codeOf(takeSnapshot({projectAbs: dir, destDir: dest, limits}));
		expect(code).toBe('SNAPSHOT_SYMLINK_UNSUPPORTED');
	});

	it('F06: local dependencies outside the project are rejected; in-project file: is allowed', async () => {
		const {dir, dest} = setupProject('f06-localdep');
		const pkgPath = path.join(dir, 'package.json');
		const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
		for (const spec of ['file:../shared-lib', 'link:../x', 'workspace:*', '/abs/path']) {
			fs.writeFileSync(pkgPath, JSON.stringify({...pkg, dependencies: {...pkg.dependencies, lib: spec}}));
			expect(await codeOf(takeSnapshot({projectAbs: dir, destDir: `${dest}-${crypto.randomBytes(3).toString('hex')}`, limits})), spec).toBe(
				'UNSUPPORTED_LOCAL_DEPENDENCY',
			);
		}
		fs.writeFileSync(pkgPath, JSON.stringify({...pkg, dependencies: {...pkg.dependencies, lib: 'file:vendor/lib.tgz'}}));
		expect(await codeOf(takeSnapshot({projectAbs: dir, destDir: `${dest}-ok`, limits}))).toBe('OK');
	});

	it('F06: missing lock file is PROJECT_LOCK_REQUIRED', async () => {
		const {dir, dest} = setupProject('f06-nolock');
		fs.rmSync(path.join(dir, 'package-lock.json'));
		expect(await codeOf(takeSnapshot({projectAbs: dir, destDir: dest, limits}))).toBe('PROJECT_LOCK_REQUIRED');
	});
});
