import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {applyOverlay, call, connect, copyFixture, preparedProject, startServer, waitForJob, writeServiceConfig, testBrowserConfig} from '../helpers/harness.js';

describe('F10 composition query', () => {
	let ctx: Awaited<ReturnType<typeof preparedProject>>;
	let dir: string;
	let pristineRoot: Buffer;

	beforeAll(async () => {
		ctx = await preparedProject({label: 'f10'});
		dir = ctx.sandbox.projectAbs('demo');
		pristineRoot = fs.readFileSync(path.join(dir, 'src', 'Root.tsx'));
	});
	afterAll(async () => {
		await ctx?.server.stop();
	});

	const restore = () => {
		fs.writeFileSync(path.join(dir, 'src', 'Root.tsx'), pristineRoot);
		fs.rmSync(path.join(dir, 'src', 'Broken.tsx'), {force: true});
	};

	it('F10: returns exactly the two fixture compositions with size, fps and frames', async () => {
		const res = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
		expect(res.isError, res.text).toBe(false);
		expect(res.data.compositions).toEqual([
			{id: 'Basic', width: 640, height: 360, fps: 30, durationInFrames: 60, durationInSeconds: 2},
			{id: 'Dynamic', width: 320, height: 180, fps: 30, durationInFrames: 30, durationInSeconds: 1},
		]);
		expect(res.data.projectVersion).toMatch(/^[0-9a-f]{64}$/);
	});

	it('F10: inputProps change calculateMetadata results', async () => {
		const res = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts', inputProps: {seconds: 3, width: 400}});
		expect(res.isError, res.text).toBe(false);
		const dynamic = res.data.compositions.find((c: {id: string}) => c.id === 'Dynamic');
		expect(dynamic).toMatchObject({width: 400, height: 180, durationInFrames: 90, durationInSeconds: 3});
	});

	it('F10: reflects the current shared sources (no stale snapshot)', async () => {
		const root = path.join(dir, 'src', 'Root.tsx');
		fs.writeFileSync(root, pristineRoot.toString().replace('id="Dynamic"', 'id="Renamed"'));
		try {
			const res = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
			expect(res.data.compositions.map((c: {id: string}) => c.id)).toEqual(['Basic', 'Renamed']);
		} finally {
			restore();
		}
	});

	it('F10: unprepared project → PROJECT_NOT_READY', async () => {
		copyFixture('basic', ctx.sandbox.projectAbs('fresh'));
		const res = await call(ctx.client, 'list_compositions', {project: '~/work/project/fresh', entry: 'src/index.ts'});
		expect(res.isError).toBe(true);
		expect(res.data.error.code).toBe('PROJECT_NOT_READY');
	});

	it('F10: syntax error → BUNDLE_FAILED naming the project-relative file, never an empty list', async () => {
		applyOverlay('syntax', dir);
		try {
			const res = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
			expect(res.isError).toBe(true);
			expect(res.data.error.code).toBe('BUNDLE_FAILED');
			expect(res.data.error.details.diagnostics.join('\n')).toMatch(/src\/Broken\.tsx:\d+:\d+/);
			expect(res.text).not.toContain(ctx.sandbox.root);
		} finally {
			restore();
		}
	});

	it('F10: missing import → BUNDLE_FAILED with a readable diagnostic', async () => {
		applyOverlay('missing-import', dir);
		try {
			const res = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
			expect(res.data.error.code).toBe('BUNDLE_FAILED');
			expect(res.data.error.details.diagnostics.join('\n')).toMatch(/remotion-mcp-package-that-does-not-exist/);
		} finally {
			restore();
		}
	});

	it('F10: busy project → PROJECT_BUSY', async () => {
		const sub = await call(ctx.client, 'render_still', {project: ctx.project, entry: 'src/index.ts', compositionId: 'Basic', output: 'out/f10-busy.png'});
		const res = await call(ctx.client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
		expect(res.data.error.code).toBe('PROJECT_BUSY');
		expect(res.data.error.details.jobIds).toContain(sub.data.jobId);
		await waitForJob(ctx.client, sub.data.jobId);
	});

	it('F10: a hanging project times out with OPERATION_TIMEOUT (configurable)', async () => {
		await ctx.server.stop();
		writeServiceConfig(ctx.sandbox, {...testBrowserConfig(), timeouts: {compositionsMs: 45_000}});
		const server = await startServer(ctx.sandbox);
		const client = await connect(server.url);
		applyOverlay('timeout-metadata', dir);
		try {
			const started = Date.now();
			const res = await call(client, 'list_compositions', {project: ctx.project, entry: 'src/index.ts'});
			expect(res.isError).toBe(true);
			expect(res.data.error.code).toBe('OPERATION_TIMEOUT');
			expect(Date.now() - started).toBeLessThan(60_000);
		} finally {
			restore();
			await client.close();
			await server.stop();
		}
	});
});
