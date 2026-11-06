import fs from 'node:fs';
import path from 'node:path';
import {describe, expect, it} from 'vitest';
import {ToolError} from '../../src/errors.js';
import {assertProjectOnDisk, formatProjectPath, parseOutputPath, parseProjectPath, parseRelativePath, prepareOutputDir, projectIdFor} from '../../src/paths.js';
import {call, connect, copyFixture, makeSandbox, startServer} from '../helpers/harness.js';

const roots = ['~/work/project'];

const codeOf = async (fn: () => unknown) => {
	try {
		await fn();
	} catch (err) {
		return (err as ToolError).code;
	}
	return 'OK';
};

describe('F04 project path resolution', () => {
	it('F04: different Homes resolve the same Home-relative project to the same project-id', () => {
		const sb = makeSandbox('f04-homes');
		const linuxHome = path.join(sb.root, 'linux-user');
		const macHome = path.join(sb.root, 'Users', 'mac-user');
		const a = parseProjectPath('~/work/project/demo', {allowedRoots: roots, homeDir: linuxHome});
		const b = parseProjectPath('~/work/project/demo/', {allowedRoots: roots, homeDir: macHome});
		expect(a.absPath).toBe(path.join(linuxHome, 'work/project/demo'));
		expect(b.absPath).toBe(path.join(macHome, 'work/project/demo'));
		expect(a.projectId).toBe(b.projectId);
		expect(a.project).toBe('~/work/project/demo');
		expect(formatProjectPath(b.project, 'out/final.mp4')).toBe('~/work/project/demo/out/final.mp4');
		expect(a.projectId).toBe(projectIdFor('~/work/project/demo'));
		expect(a.projectId).not.toContain(linuxHome);
	});

	it('F04: the running service resolves against its own Home and answers in Home-relative form', async () => {
		const sb = makeSandbox('f04-server', {homeName: 'mac-home'});
		copyFixture('basic', sb.projectAbs('demo'));
		fs.rmSync(path.join(sb.projectAbs('demo'), 'package-lock.json'));
		const server = await startServer(sb);
		try {
			const client = await connect(server.url);
			const res = await call(client, 'prepare_project', {project: '~/work/project/demo', entry: 'src/index.ts'});
			expect(res.isError).toBe(false);
			expect(res.data.project).toBe('~/work/project/demo');
			expect(res.text).not.toContain(sb.home);
			await client.close();
		} finally {
			await server.stop();
		}
	});

	it('F04: rejects absolute, ~user, traversal, unknown roots and the root itself', async () => {
		const home = '/home/x';
		const p = (input: unknown) => () => parseProjectPath(input, {allowedRoots: roots, homeDir: home});
		expect(await codeOf(p('/Users/x/work/project/demo'))).toBe('PROJECT_PATH_INVALID');
		expect(await codeOf(p('~other/work/project/demo'))).toBe('PROJECT_PATH_INVALID');
		expect(await codeOf(p('~/work/project/../secret'))).toBe('PROJECT_PATH_INVALID');
		expect(await codeOf(p('~/work/project/./demo'))).toBe('PROJECT_PATH_INVALID');
		expect(await codeOf(p('~/work/project//demo'))).toBe('PROJECT_PATH_INVALID');
		expect(await codeOf(p('work/project/demo'))).toBe('PROJECT_PATH_INVALID');
		expect(await codeOf(p('~/Documents/demo'))).toBe('PROJECT_PATH_NOT_ALLOWED');
		expect(await codeOf(p('~/work/projectX/demo'))).toBe('PROJECT_PATH_NOT_ALLOWED');
		expect(await codeOf(p('~/work/project'))).toBe('PROJECT_PATH_NOT_ALLOWED');
	});

	it('F04: entry/output must be project-relative; output must stay in out/', async () => {
		expect(parseRelativePath('src/index.ts', 'entry')).toBe('src/index.ts');
		expect(await codeOf(() => parseRelativePath('/etc/passwd', 'entry'))).toBe('INVALID_ARGUMENT');
		expect(await codeOf(() => parseRelativePath('../x.ts', 'entry'))).toBe('INVALID_ARGUMENT');
		expect(parseOutputPath('out/final.mp4', '.mp4')).toBe('out/final.mp4');
		expect(parseOutputPath('out/sub/预览 1.png', '.png')).toBe('out/sub/预览 1.png');
		expect(await codeOf(() => parseOutputPath('final.mp4', '.mp4'))).toBe('OUTPUT_PATH_INVALID');
		expect(await codeOf(() => parseOutputPath('src/final.mp4', '.mp4'))).toBe('OUTPUT_PATH_INVALID');
		expect(await codeOf(() => parseOutputPath('out/../final.mp4', '.mp4'))).toBe('OUTPUT_PATH_INVALID');
		expect(await codeOf(() => parseOutputPath('out/final.mov', '.mp4'))).toBe('OUTPUT_PATH_INVALID');
		expect(await codeOf(() => parseOutputPath('out/.hidden.mp4', '.mp4'))).toBe('OUTPUT_PATH_INVALID');
	});

	it('F04: symlinks escaping the project or root are rejected', async () => {
		const sb = makeSandbox('f04-symlink');
		const outside = path.join(sb.root, 'outside');
		fs.mkdirSync(outside, {recursive: true});
		// out/ → outside the project
		const demo = sb.projectAbs('demo');
		fs.mkdirSync(demo, {recursive: true});
		fs.symlinkSync(outside, path.join(demo, 'out'));
		expect(await codeOf(() => prepareOutputDir(demo, 'out/final.mp4'))).toBe('OUTPUT_PATH_INVALID');
		// nested out/sub → outside
		const demo2 = sb.projectAbs('demo2');
		fs.mkdirSync(path.join(demo2, 'out'), {recursive: true});
		fs.symlinkSync(outside, path.join(demo2, 'out', 'sub'));
		expect(await codeOf(() => prepareOutputDir(demo2, 'out/sub/final.mp4'))).toBe('OUTPUT_PATH_INVALID');
		// project itself is a symlink leaving the allowed root
		fs.symlinkSync(outside, path.join(sb.projectsRoot, 'escape'));
		const ref = parseProjectPath('~/work/project/escape', {allowedRoots: roots, homeDir: sb.home});
		expect(await codeOf(() => assertProjectOnDisk(ref, sb.home))).toBe('PROJECT_PATH_NOT_ALLOWED');
		expect(fs.readdirSync(outside)).toEqual([]);
	});

	it('F04: Chinese and space characters in project and output paths work', async () => {
		const sb = makeSandbox('f04-unicode');
		const name = '中文 项目';
		fs.mkdirSync(sb.projectAbs(name), {recursive: true});
		const ref = parseProjectPath(`~/work/project/${name}`, {allowedRoots: roots, homeDir: sb.home});
		await assertProjectOnDisk(ref, sb.home);
		const dir = await prepareOutputDir(ref.absPath, 'out/成品 1.mp4');
		expect(fs.statSync(dir).isDirectory()).toBe(true);
		expect(formatProjectPath(ref.project, 'out/成品 1.mp4')).toBe('~/work/project/中文 项目/out/成品 1.mp4');
		// NFD input (macOS file names) maps to the same ID as NFC.
		expect(projectIdFor(`~/work/project/${name}`.normalize('NFD'))).toBe(ref.projectId);
		expect(projectIdFor('~/work/project/café'.normalize('NFD'))).toBe(projectIdFor('~/work/project/café'.normalize('NFC')));
	});
});
