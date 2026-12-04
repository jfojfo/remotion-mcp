import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {PNG} from 'pngjs';
import {create} from 'tar';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {ensureStorageLayout, loadConfig} from '../../src/config.js';
import {Service} from '../../src/service.js';
import {createHttpServer} from '../../src/http.js';
import {pullArtifact, uploadProject} from '../../src/transfer.js';
import {verifyPng} from '../../src/verify.js';
import {call, connect, copyFixture, makeSandbox, REPO_ROOT, sha256, TEST_TOKEN} from '../helpers/harness.js';
import type {Artifact} from '../../src/store.js';

// Verify the actual HTTP boundary and outgoing headers; no render is needed to
// determine whether a file request requires or leaks a credential.
describe('F26 public file upload/download, authenticated deletion and MCP routes', () => {
	const sb = makeSandbox('f26-public');
	const config = loadConfig({baseDir: sb.serviceDir, homeDir: sb.home, env: {REMOTION_MCP_TOKEN: TEST_TOKEN}});
	ensureStorageLayout(config.storage);
	const service = new Service(config), server = createHttpServer(service, config);
	let artifact: Artifact, url: string;
	const fileHeaders: (string | undefined)[] = [];
	const uploadHeaders: (string | undefined)[] = [];
	server.on('request', req => { if (req.url?.startsWith('/artifacts/')) fileHeaders.push(req.headers.authorization); });
	server.on('request', req => { if (req.url?.startsWith('/projects?') && req.method === 'POST') uploadHeaders.push(req.headers.authorization); });
	beforeAll(async () => {
		await service.start();
		const source = path.join(sb.root, 'source.png');
		const png = new PNG({width: 32, height: 32}); png.data.fill(255); fs.writeFileSync(source, PNG.sync.write(png));
		artifact = await service.artifacts.commit({source, jobId: 'job_public_abcdef', projectId: 'public-0123456789ab', output: 'out/test.png', media: await verifyPng(source), record: () => {}, beforeCommit: () => {}});
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		url = `http://127.0.0.1:${(server.address() as {port: number}).port}/mcp`;
	});
	afterAll(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await service.stop(); });
	it('serves GET/HEAD without a token, including an unrelated Origin or incorrect Authorization', async () => {
		for (const headers of [{}, {Origin: 'https://another.example'}, {Authorization: 'Bearer invalid'}]) {
			const res = await fetch(new URL(artifact.downloadPath!, url), {headers});
			expect(res.status).toBe(200); expect(res.headers.get('www-authenticate')).toBeNull();
			expect(Buffer.from(await res.arrayBuffer()).equals(fs.readFileSync(path.join(sb.root, 'source.png')))).toBe(true);
		}
		const head = await fetch(new URL(artifact.downloadPath!, url), {method: 'HEAD'});
		expect(head.status).toBe(200); expect(head.headers.get('content-length')).toBe(String(artifact.bytes)); expect((await head.arrayBuffer()).byteLength).toBe(0);
	});
	it('continues requiring credentials for MCP, delete and non-read artifact methods', async () => {
		for (const [route, method] of [['/mcp', 'POST'], ['/projects/project/revision', 'DELETE'], [artifact.downloadPath!, 'POST']]) {
			const res = await fetch(new URL(route, url), {method}); expect(res.status).toBe(401); expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
		}
		const deniedOrigin = await fetch(url, {method: 'POST', headers: {Authorization: `Bearer ${TEST_TOKEN}`, Origin: 'https://another.example'}}); expect(deniedOrigin.status).toBe(403);
		expect((await fetch(new URL('/artifacts/', url))).status).toBe(404);
	});
	it('uploads without authentication, retains Origin checks, and runs the CLI with no token file', async () => {
		const directory = path.join(sb.root, 'upload-source'); copyFixture('basic', directory);
		const archive = path.join(sb.root, 'project.tar.gz');
		await create({file: archive, cwd: directory, gzip: true}, fs.readdirSync(directory));
		for (const auth of [undefined, 'Bearer incorrect']) {
			const headers: Record<string, string> = {'Content-Type': 'application/gzip'};
			if (auth) headers.Authorization = auth;
			const response = await fetch(new URL('/projects?name=anonymous', url), {method: 'POST', headers, body: fs.readFileSync(archive)});
			expect(response.status).toBe(201); expect(response.headers.get('www-authenticate')).toBeNull();
			expect((await response.json()).project).toMatch(/^upload:/);
		}
		const deniedOrigin = await fetch(new URL('/projects?name=denied', url), {method: 'POST', headers: {Origin: 'https://another.example'}});
		expect(deniedOrigin.status).toBe(403);
		uploadHeaders.length = 0;
		await uploadProject({directory, name: 'helper', url, token: TEST_TOKEN});
		const env = {...process.env, REMOTION_MCP_URL: url, REMOTION_MCP_TOKEN_FILE: path.join(sb.root, 'missing-token')};
		delete env.REMOTION_MCP_TOKEN;
		const {stdout} = await promisify(execFile)(process.execPath, [path.join(REPO_ROOT, 'dist/client.js'), 'upload', directory, '--name=cli'], {env});
		expect(JSON.parse(stdout).project).toMatch(/^upload:/);
		expect(uploadHeaders).toEqual([undefined, undefined]);
	});
	it('downloads and resumes with the client without putting its MCP token on file requests', async () => {
		fileHeaders.length = 0;
		const destination = path.join(sb.root, 'download.png');
		const part = await fetch(new URL(artifact.downloadPath!, url), {headers: {Range: 'bytes=0-9'}}); expect(part.status).toBe(206);
		fs.writeFileSync(path.join(sb.root, `.download.png.${artifact.artifactId}.partial`), Buffer.from(await part.arrayBuffer()));
		await pullArtifact({artifact, destination, url, token: TEST_TOKEN});
		expect(sha256(destination)).toBe(artifact.sha256); expect(fileHeaders.length).toBeGreaterThanOrEqual(2); expect(fileHeaders.every(h => h === undefined)).toBe(true);
	});
	it('removes an old empty download lock left by a crash, but respects a fresh one', async () => {
		const destination = path.join(sb.root, 'locked.png');
		const lock = path.join(sb.root, `.locked.png.${artifact.artifactId}.partial.lock`);
		fs.writeFileSync(lock, '');
		await expect(pullArtifact({artifact, destination, url})).rejects.toMatchObject({code: 'EEXIST'});
		const old = new Date(Date.now() - 60_000); fs.utimesSync(lock, old, old);
		await pullArtifact({artifact, destination, url});
		expect(sha256(destination)).toBe(artifact.sha256); expect(fs.existsSync(lock)).toBe(false);
	});
	it('lists retained source revisions and deletes an exact revision through authenticated MCP', async () => {
		const directory = path.join(sb.root, 'revisions'); copyFixture('basic', directory);
		const first = await uploadProject({directory, name: 'revisions', url});
		fs.unlinkSync(path.join(directory, 'tsconfig.json'));
		fs.writeFileSync(path.join(directory, 'remotion.config.ts'), 'export {};');
		const second = await uploadProject({directory, name: 'revisions', url});
		expect(second.warnings?.join(' ')).toContain('tsconfig.json');
		const client = await connect(url);
		try {
			const list = async () => (await call(client, 'list_project_revisions', {project: first.project})).data.revisions;
			expect(await list()).toEqual([first.project, second.project].sort());
			expect((await call(client, 'delete_project_revision', {project: first.project})).data.status).toBe('deleted');
			expect(await list()).toEqual([second.project]);
		} finally { await client.close(); }
	});
	it('fails a queued job whose uploaded revision vanished, and releases the project lock', async () => {
		const directory = path.join(sb.root, 'vanish-source'); copyFixture('basic', directory);
		const uploaded = await uploadProject({directory, name: 'vanish', url});
		const submitted = await service.submit('prepare', {project: uploaded.project, entry: 'src/index.ts'});
		fs.unlinkSync(path.join(config.storage.uploadedProjectsDir, `${uploaded.projectId}.${uploaded.projectVersion}.json`));
		for (let i = 0; i < 100 && service.store.get(submitted.jobId)!.status === 'queued'; i++) await new Promise(r => setTimeout(r, 10));
		const job = service.store.get(submitted.jobId)!;
		expect(job.status).toBe('failed'); expect(job.error?.code).toBe('PROJECT_NOT_FOUND');
		expect((service as unknown as {locks: Map<string, unknown>}).locks.has(uploaded.projectId)).toBe(false);
	});
	it('executes the download example discovered through MCP, with no credential on the HTTP request', async () => {
		const client = await connect(url);
		try {
			const {fileTransfer} = (await call(client, 'get_server_info')).data;
			expect(fileTransfer.download.authentication.required).toBe(false);
			const directory = path.join(sb.root, 'documented-download'); fs.mkdirSync(directory);
			fileHeaders.length = 0;
			await promisify(execFile)('sh', ['-ec', fileTransfer.examples.download], {cwd: directory, env: {...process.env, SERVICE_BASE: url.replace(/\/mcp$/, ''), DOWNLOAD_PATH: artifact.downloadPath!, EXPECTED_BYTES: String(artifact.bytes), EXPECTED_SHA256: artifact.sha256}});
			expect(sha256(path.join(directory, 'final.mp4'))).toBe(artifact.sha256);
			expect(fs.statSync(path.join(directory, 'final.mp4')).size).toBe(artifact.bytes);
			expect(fileHeaders).toEqual([undefined]);
		} finally { await client.close(); }
	});
});
