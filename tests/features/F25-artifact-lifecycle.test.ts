import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {PNG} from 'pngjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ArtifactStore} from '../../src/artifacts.js';
import {ensureStorageLayout, loadConfig} from '../../src/config.js';
import {makeSandbox, TEST_TOKEN} from '../helpers/harness.js';
import {Service} from '../../src/service.js';
import {createHttpServer} from '../../src/http.js';
import {pullArtifact} from '../../src/transfer.js';
import {verifyPng} from '../../src/verify.js';

const setup = (extra = {}) => {
	const sb = makeSandbox('f25');
	const config = loadConfig({baseDir: sb.serviceDir, homeDir: sb.home, env: {REMOTION_MCP_TOKEN: TEST_TOKEN}});
	Object.assign(config.artifacts, extra); ensureStorageLayout(config.storage);
	const source = path.join(sb.root, 'verified'); fs.writeFileSync(source, 'verified bytes');
	const store = new ArtifactStore(config); store.load();
	const args = {jobId: 'job_test_abcdef', projectId: 'demo-0123456789ab', output: 'out/sample.png', source, media: {format: 'png' as const, width: 1, height: 1}, record: () => {}, beforeCommit: () => {}};
	return {sb, config, source, store, args};
};
afterEach(() => vi.restoreAllMocks());

describe('F25 immutable artifact lifecycle and crash windows', () => {
	it('refuses capacity exhaustion without evicting an unexpired artifact', async () => {
		const {store, args} = setup({maxBytes: 20});
		const artifact = await store.commit(args);
		await expect(store.commit({...args, jobId: 'job_other_abcdef'})).rejects.toMatchObject({code: 'ARTIFACT_CAPACITY'});
		const lease = await store.open(artifact.downloadPath!); expect(await lease.handle.readFile('utf8')).toBe('verified bytes'); await lease.handle.close(); lease.release();
	});
	it('protects active downloads during expiry pruning, then expires with a distinct error', async () => {
		const {store, args, config} = setup({retentionHours: 1, maxConcurrentDownloads: 1});
		const artifact = await store.commit(args);
		const lease = await store.open(artifact.downloadPath!);
		await expect(store.open(artifact.downloadPath!)).rejects.toMatchObject({code: 'DOWNLOAD_BUSY'});
		vi.spyOn(Date, 'now').mockReturnValue(Date.parse(artifact.expiresAt!) + 1);
		await store.prune(); expect(await lease.handle.readFile('utf8')).toBe('verified bytes');
		await lease.handle.close(); lease.release(); await store.prune();
		await expect(store.open(artifact.downloadPath!)).rejects.toMatchObject({code: 'ARTIFACT_EXPIRED'});
		expect(fs.existsSync(path.join(config.storage.artifactsDir, 'demo-0123456789ab', args.jobId, args.output))).toBe(false);
	});
	it('recovers a file committed before its manifest, but never trusts an unmatched file', async () => {
		const {store, args, config} = setup();
		let publishing: any;
		const artifact = await store.commit({...args, record: rec => { publishing = rec; }});
		fs.unlinkSync(path.join(config.storage.artifactStateDir, `${args.jobId}.json`));
		const recovered = new ArtifactStore(config); recovered.load();
		expect(await recovered.recover(args.projectId, publishing)).toEqual(artifact);
		const lease = await recovered.open(artifact.downloadPath!); await lease.handle.close(); lease.release();
		fs.writeFileSync(path.join(config.storage.artifactsDir, args.projectId, args.jobId, args.output), 'corrupted');
		expect(await recovered.recover(args.projectId, publishing)).toBeNull();
		await expect(recovered.open(artifact.downloadPath!)).rejects.toMatchObject({code: 'ARTIFACT_UNAVAILABLE'});
	});
	it('cancellation before commit leaves no downloadable record or partial file', async () => {
		const {store, args, config} = setup();
		await expect(store.commit({...args, beforeCommit: () => { throw new Error('cancelled'); }})).rejects.toThrow('cancelled');
		expect(fs.readdirSync(config.storage.artifactStateDir)).toEqual([]);
		const files = fs.readdirSync(config.storage.artifactsDir, {recursive: true}).map(String);
		expect(files.some(f => f.endsWith('.partial') || f.endsWith('.png'))).toBe(false);
	});
	it('serves downloads while another commit is still copying and hashing', async () => {
		const {store, args, sb} = setup();
		const artifact = await store.commit(args);
		const big = path.join(sb.root, 'big'); fs.writeFileSync(big, crypto.randomBytes(32 * 1024 ** 2));
		let committed = false;
		const pending = store.commit({...args, jobId: 'job_big_abcdef', source: big}).then(a => { committed = true; return a; });
		const lease = await store.open(artifact.downloadPath!);
		expect(committed).toBe(false);
		expect(await lease.handle.readFile('utf8')).toBe('verified bytes'); await lease.handle.close(); lease.release();
		expect((await pending).bytes).toBe(32 * 1024 ** 2);
	});
	it('a failed open releases its download slot', async () => {
		const {store, args, config} = setup({maxConcurrentDownloads: 1});
		const artifact = await store.commit(args);
		fs.unlinkSync(path.join(config.storage.artifactsDir, args.projectId, args.jobId, args.output));
		await expect(store.open(artifact.downloadPath!)).rejects.toMatchObject({code: 'ARTIFACT_UNAVAILABLE'});
		await expect(store.open(artifact.downloadPath!)).rejects.toMatchObject({code: 'ARTIFACT_UNAVAILABLE'});
	});
	it('a stopping service rejects new compositions queries and jobs', async () => {
		const {config} = setup();
		const service = new Service(config); await service.start(); await service.stop();
		await expect(service.listCompositions({project: 'upload:demo-0123456789ab/' + 'a'.repeat(64), entry: 'src/index.ts'})).rejects.toMatchObject({code: 'INTERRUPTED'});
		await expect(service.submit('prepare', {project: 'upload:demo-0123456789ab/' + 'a'.repeat(64), entry: 'src/index.ts'})).rejects.toMatchObject({code: 'INTERRUPTED'});
	});
	it('releases a large HTTP download after disconnect and resumes verified bytes without buffering the file', async () => {
		const {config, args, source, sb} = setup({maxConcurrentDownloads: 1});
		const png = new PNG({width: 2048, height: 2048}); crypto.randomFillSync(png.data);
		fs.writeFileSync(source, PNG.sync.write(png, {deflateLevel: 0}));
		const media = await verifyPng(source);
		const service = new Service(config); await service.start();
		const server = createHttpServer(service, config);
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
		const address = server.address() as {port: number}; const url = `http://127.0.0.1:${address.port}/mcp`;
		try {
			const artifact = await service.artifacts.commit({...args, media});
			expect(artifact.bytes).toBeGreaterThan(16 * 1024 ** 2);
			const response = await fetch(new URL(artifact.downloadPath!, url), {headers: {Authorization: `Bearer ${TEST_TOKEN}`}});
			const reader = response.body!.getReader(); const first = await reader.read(); await reader.cancel();
			let status = 409;
			for (let i = 0; i < 100 && status === 409; i++) {
				await new Promise(r => setTimeout(r, 10));
				status = (await fetch(new URL(artifact.downloadPath!, url), {method: 'HEAD', headers: {Authorization: `Bearer ${TEST_TOKEN}`}})).status;
			}
			expect(status).toBe(200);
			const destination = path.join(sb.root, 'large.png');
			fs.writeFileSync(path.join(sb.root, `.large.png.${artifact.artifactId}.partial`), first.value!);
			const result = await pullArtifact({artifact, destination, url, token: TEST_TOKEN});
			expect(result.sha256).toBe(artifact.sha256); expect((await verifyPng(destination)).width).toBe(2048);
		} finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await service.stop(); }
	});
});
