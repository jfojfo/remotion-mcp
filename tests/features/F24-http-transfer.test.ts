import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {create} from 'tar';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {uploadProject, pullArtifact, transferUrl} from '../../src/transfer.js';
import {call, connect, copyFixture, makeSandbox, startServer, testBrowserConfig, writeServiceConfig, waitForJob, sha256, TEST_TOKEN, type Sandbox, type RunningServer} from '../helpers/harness.js';

describe('F24 HTTP upload and immutable artifact downloads without a shared root', () => {
	let sb: Sandbox, server: RunningServer, client: Awaited<ReturnType<typeof connect>>;
	let uploaded: Awaited<ReturnType<typeof uploadProject>>, first: any, second: any;
	const headers = {Authorization: `Bearer ${TEST_TOKEN}`};
	const endpoint = (route: string) => transferUrl(server.url, route);
	beforeAll(async () => {
		sb = makeSandbox('f24');
		writeServiceConfig(sb, {...testBrowserConfig(), allowedRoots: [], defaultDelivery: 'download'});
		server = await startServer(sb); client = await connect(server.url);
		const input = path.join(sb.root, 'client-only'); copyFixture('basic', input);
		uploaded = await uploadProject({directory: input, name: 'upload-demo', url: server.url});
		await fsp.rm(input, {recursive: true});
		const prepared = await call(client, 'prepare_project', {project: uploaded.project, entry: 'src/index.ts'});
		expect(prepared.isError, prepared.text).toBe(false);
		expect((await waitForJob(client, prepared.data.jobId)).job.status).toBe('succeeded');
		for (const frame of [10, 45]) {
			const submitted = await call(client, 'render_still', {project: uploaded.project, entry: 'src/index.ts', compositionId: 'Basic', frame, output: 'out/nested/preview.png'});
			expect(submitted.isError, submitted.text).toBe(false);
			const {job} = await waitForJob(client, submitted.data.jobId);
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			if (!first) first = job; else second = job;
		}
	});
	afterAll(async () => { await client?.close(); await server?.stop(); });
	it('renders from an uploaded revision after the client source is removed; same filenames retain distinct bytes', async () => {
		expect(uploaded.project).toMatch(/^upload:/);
		expect(fs.readdirSync(sb.projectsRoot)).toEqual([]);
		expect(first.artifact.kind).toBe('download');
		expect(first.artifact.downloadPath).not.toBe(second.artifact.downloadPath);
		expect(first.artifact.sha256).not.toBe(second.artifact.sha256);
		for (const job of [first, second]) {
			const local = path.join(sb.root, 'downloads', `${job.jobId}.png`);
			await pullArtifact({artifact: job.artifact, destination: local, url: server.url});
			expect(sha256(local)).toBe(job.artifact.sha256);
		}
	});
	it('allows anonymous artifact reads while MCP and project deletion remain authenticated', async () => {
		for (const headers of [{}, {Authorization: 'Bearer wrong-token'}, {Origin: 'https://untrusted.example'}]) {
			const res = await fetch(endpoint(first.artifact.downloadPath), {headers}); expect(res.status).toBe(200); await res.arrayBuffer();
		}
		expect((await fetch(server.url, {method: 'POST'})).status).toBe(401);
		expect((await fetch(endpoint('/projects'), {method: 'POST'})).status).toBe(415);
		expect((await fetch(endpoint('/projects'), {method: 'DELETE'})).status).toBe(401);
		expect((await fetch(endpoint('/artifacts/unknown'))).status).toBe(404);
		expect((await fetch(endpoint(first.artifact.downloadPath), {method: 'POST'})).status).toBe(401);
		expect((await fetch(endpoint(first.artifact.downloadPath), {method: 'POST', headers})).status).toBe(405);
	});
	it('supports HEAD, suffix/open ranges, If-Range and rejects invalid ranges', async () => {
		const artifact = first.artifact, url = endpoint(artifact.downloadPath);
		const head = await fetch(url, {method: 'HEAD'});
		expect(head.status).toBe(200); expect(Number(head.headers.get('content-length'))).toBe(artifact.bytes);
		expect((await head.arrayBuffer()).byteLength).toBe(0);
		for (const range of ['bytes=0-9', 'bytes=-10', `bytes=${artifact.bytes - 10}-`]) {
			const res = await fetch(url, {headers: {Range: range}});
			expect(res.status).toBe(206); expect((await res.arrayBuffer()).byteLength).toBe(10);
		}
		for (const range of ['bytes=99999999-', 'bytes=-0', 'bytes=5-1', 'bytes=0-1,3-4', 'bytes=9007199254740993-']) expect((await fetch(url, {headers: {Range: range}})).status).toBe(416);
		const mismatch = await fetch(url, {headers: {Range: 'bytes=0-9', 'If-Range': '"wrong"'}});
		expect(mismatch.status).toBe(200); await mismatch.arrayBuffer();
	});
	it('resumes a partial download, refuses local clobber by default, and preserves original on checksum failure', async () => {
		const artifact = first.artifact, target = path.join(sb.root, 'resume.png');
		const res = await fetch(endpoint(artifact.downloadPath), {headers: {Range: 'bytes=0-31'}});
		const partial = path.join(sb.root, `.resume.png.${artifact.artifactId}.partial`);
		fs.writeFileSync(partial, Buffer.from(await res.arrayBuffer()));
		await pullArtifact({artifact, destination: target, url: server.url});
		expect(sha256(target)).toBe(artifact.sha256);
		await expect(pullArtifact({artifact: second.artifact, destination: target, url: server.url, token: TEST_TOKEN})).rejects.toThrow('already exists');
		const badPartial = path.join(sb.root, `.resume.png.${second.artifact.artifactId}.partial`);
		fs.writeFileSync(badPartial, Buffer.alloc(second.artifact.bytes, 1));
		await expect(pullArtifact({artifact: second.artifact, destination: target, url: server.url, token: TEST_TOKEN, overwrite: true})).rejects.toThrow('SHA-256');
		expect(sha256(target)).toBe(artifact.sha256);
		await pullArtifact({artifact: second.artifact, destination: target, url: server.url, token: TEST_TOKEN, overwrite: true});
		expect(sha256(target)).toBe(second.artifact.sha256);
	});
	it('rejects traversal/link archives without leaving partial projects', async () => {
		const dir = path.join(sb.root, 'unsafe'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'file'), 'x');
		fs.symlinkSync('/tmp', path.join(dir, 'link'));
		for (const variant of ['traversal', 'link']) {
			const file = path.join(sb.root, `${variant}.tar.gz`);
			await create({file, cwd: dir, gzip: true, ...(variant === 'traversal' ? {prefix: '../'} : {})}, [variant === 'link' ? 'link' : 'file']);
			const response = await fetch(endpoint('/projects?name=invalid'), {method: 'POST', headers: {'content-type': 'application/gzip'}, body: fs.readFileSync(file)});
			expect(response.status).toBe(400);
		}
		expect(fs.readdirSync(path.join(sb.serviceDir, '.remotion-mcp/data/uploads'))).toEqual([]);
	});
	it('keeps artifacts after cache cleanup and an actual process restart', async () => {
		expect((await call(client, 'cleanup_project', {project: uploaded.project})).data.status).toBe('cleaned');
		await client.close(); await server.stop(); server = await startServer(sb); client = await connect(server.url);
		const historical = await call(client, 'get_render_job', {jobId: first.jobId});
		expect(historical.data.artifact.sha256).toBe(first.artifact.sha256);
		await pullArtifact({artifact: first.artifact, destination: path.join(sb.root, 'after-restart.png'), url: server.url});
		expect(sha256(path.join(sb.root, 'after-restart.png'))).toBe(first.artifact.sha256);
	});
	it('reuses prepared dependencies across uploaded source revisions and rejects deletion while busy', async () => {
		// Cleanup invalidated the workspace, so prepare the original revision once again.
		const prep = await call(client, 'prepare_project', {project: uploaded.project, entry: 'src/index.ts'});
		expect((await waitForJob(client, prep.data.jobId)).job.status).toBe('succeeded');
		const source = path.join(sb.root, 'revision-two'); copyFixture('basic', source);
		fs.appendFileSync(path.join(source, 'src/Root.tsx'), '\n// revision two\n');
		const revision = await uploadProject({directory: source, name: 'upload-demo', url: server.url});
		expect(revision.projectId).toBe(uploaded.projectId); expect(revision.projectVersion).not.toBe(uploaded.projectVersion);
		const compositions = await call(client, 'list_compositions', {project: revision.project, entry: 'src/index.ts'});
		expect(compositions.isError, compositions.text).toBe(false); expect(compositions.data.projectVersion).toBe(revision.projectVersion);
		const submit = await call(client, 'render_still', {project: revision.project, entry: 'src/index.ts', compositionId: 'Basic'});
		const route = '/projects/' + revision.project.slice(7);
		expect((await fetch(endpoint(route), {method: 'DELETE', headers})).status).toBe(409);
		await call(client, 'cancel_render_job', {jobId: submit.data.jobId}); await waitForJob(client, submit.data.jobId);
		expect((await fetch(endpoint(route), {method: 'DELETE', headers})).status).toBe(200);
		const removed = await call(client, 'prepare_project', {project: revision.project, entry: 'src/index.ts'});
		expect(removed.data.error.code).toBe('PROJECT_NOT_FOUND');
		const original = await fetch(endpoint(first.artifact.downloadPath), {headers}); expect(original.status).toBe(200); await original.arrayBuffer();
	});
	it('rejects compressed and expanded size overflow and cleans staging data', async () => {
		await client.close(); await server.stop();
		const configFile = path.join(sb.serviceDir, '.remotion-mcp/data/config.json');
		const config = JSON.parse(fs.readFileSync(configFile, 'utf8')); config.snapshot = {maxBytes: 512, maxFiles: 100};
		fs.writeFileSync(configFile, JSON.stringify(config)); server = await startServer(sb); client = await connect(server.url);
		const compressed = await fetch(endpoint('/projects?name=large'), {method: 'POST', headers: {'content-type': 'application/gzip'}, body: Buffer.alloc(1024)});
		expect(compressed.status).toBe(413);
		const dir = path.join(sb.root, 'large'); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'large'), Buffer.alloc(30_000));
		const file = path.join(sb.root, 'large.tar.gz'); await create({file, cwd: dir, gzip: true}, ['large']);
		expect(fs.statSync(file).size).toBeLessThan(512);
		const expanded = await fetch(endpoint('/projects?name=expanded'), {method: 'POST', headers: {'content-type': 'application/gzip'}, body: fs.readFileSync(file)});
		expect(expanded.status).toBeGreaterThanOrEqual(400);
		expect(fs.readdirSync(path.join(sb.serviceDir, '.remotion-mcp/data/uploads'))).toEqual([]);
	});
});
