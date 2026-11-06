import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, prepareAnother, preparedProject, waitForJob} from '../helpers/harness.js';

const isRoot = process.getuid?.() === 0;

const treeDigest = (dir: string) => {
	const h = crypto.createHash('sha256');
	for (const rel of fs.readdirSync(dir, {recursive: true}).map(String).sort()) {
		const abs = path.join(dir, rel);
		const st = fs.lstatSync(abs);
		h.update(`${rel}|${st.size}|${st.mtimeMs}\n`);
		if (st.isFile()) h.update(fs.readFileSync(abs));
	}
	return h.digest('hex');
};

describe('F19 cleanup only touches the project cache', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let projectB: string;
	let runtime: string;
	let cacheOf: (projectId: string) => string;
	let idA: string;
	let idB: string;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f19', name: 'a'});
		projectB = await prepareAnother(ctx.client, ctx.sandbox, 'b');
		runtime = path.join(ctx.sandbox.serviceDir, '.remotion-mcp');
		cacheOf = (id) => path.join(runtime, 'cache', 'projects', id);
		const still = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/a.png'});
		await waitForJob(ctx.client, still.data.jobId);
		const ids = fs.readdirSync(path.join(runtime, 'cache', 'projects'));
		idA = ids.find((n) => n.startsWith('a-'))!;
		idB = ids.find((n) => n.startsWith('b-'))!;
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	it.skipIf(isRoot)('F19: an undeletable entry gives status partial with project-relative failures; the environment is no longer ready', async () => {
		const [key] = fs.readdirSync(path.join(cacheOf(idA), 'workspaces'));
		const locked = path.join(cacheOf(idA), 'workspaces', key, 'node_modules', 'react');
		fs.chmodSync(locked, 0o555);
		try {
			const res = await call(ctx.client, 'cleanup_project', {project: ctx.project});
			expect(res.isError, res.text).toBe(false);
			expect(res.data.status).toBe('partial');
			expect(res.data.failures.length).toBeGreaterThan(0);
			for (const f of res.data.failures) {
				expect(f.path.startsWith(`.remotion-mcp/cache/projects/${idA}/`)).toBe(true);
				expect(f.error).toMatch(/EACCES|EPERM/);
			}
			expect(res.text).not.toContain(ctx.sandbox.root);
			const comps = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
			expect(comps.data.error.code).toBe('PROJECT_NOT_READY');
		} finally {
			fs.chmodSync(locked, 0o755);
		}
	});

	it('F19: cleanup removes only project A cache; B, the browser, job data and shared files stay', async () => {
		const outside = path.join(ctx.sandbox.root, 'outside-target');
		fs.mkdirSync(outside, {recursive: true});
		fs.writeFileSync(path.join(outside, 'precious.txt'), 'do not delete');
		fs.mkdirSync(path.join(cacheOf(idA), 'tmp'), {recursive: true});
		fs.symlinkSync(outside, path.join(cacheOf(idA), 'tmp', 'link-to-outside'));

		const before = {
			sharedA: treeDigest(ctx.sandbox.projectAbs('a')),
			sharedB: treeDigest(ctx.sandbox.projectAbs('b')),
			cacheB: treeDigest(cacheOf(idB)),
			browsers: treeDigest(path.join(runtime, 'cache', 'browsers')),
			data: fs.readdirSync(path.join(runtime, 'data', 'state', 'jobs')).sort(),
			logs: fs.readdirSync(path.join(runtime, 'data', 'logs')).sort(),
		};
		const res = await call(ctx.client, 'cleanup_project', {project: ctx.project});
		expect(res.isError, res.text).toBe(false);
		expect(res.data.status).toBe('cleaned');
		expect(res.data.projectId).toBe(idA);
		expect(res.data.reclaimedBytes).toBeGreaterThan(0);
		expect(res.data.removed.every((p: string) => p.startsWith(`.remotion-mcp/cache/projects/${idA}`))).toBe(true);
		expect(fs.existsSync(cacheOf(idA))).toBe(false);

		expect(fs.readFileSync(path.join(outside, 'precious.txt'), 'utf8')).toBe('do not delete');
		expect(treeDigest(ctx.sandbox.projectAbs('a'))).toBe(before.sharedA);
		expect(fs.existsSync(path.join(ctx.sandbox.projectAbs('a'), 'out', 'a.png'))).toBe(true);
		expect(treeDigest(ctx.sandbox.projectAbs('b'))).toBe(before.sharedB);
		expect(treeDigest(cacheOf(idB))).toBe(before.cacheB);
		expect(treeDigest(path.join(runtime, 'cache', 'browsers'))).toBe(before.browsers);
		expect(fs.readdirSync(path.join(runtime, 'data', 'state', 'jobs')).sort()).toEqual(before.data);
		expect(fs.readdirSync(path.join(runtime, 'data', 'logs')).sort()).toEqual(before.logs);

		const compsB = await call(ctx.client, 'list_compositions', {project: projectB, entry: 'src/index.ts'});
		expect(compsB.isError, compsB.text).toBe(false);
	});
});
