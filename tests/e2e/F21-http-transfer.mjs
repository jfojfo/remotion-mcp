#!/usr/bin/env node
/** Run on Linux from a private checkout: npm run test:e2e (alias test:e2e:http). No shared project/output paths. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PNG} from 'pngjs';
import {sha256File} from '../../dist/fs-utils.js';
import {transferUrl} from '../../dist/transfer.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const expectedVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
const runId = process.env.F21_RUN_ID ?? new Date().toISOString().replace(/[:.]/g, '-') + '-http';
const runDir = path.join(repo, 'docs/verification', runId);
const local = fs.mkdtempSync(path.join(os.tmpdir(), 'remotion-http-e2e-'));
const url = process.env.REMOTION_MCP_URL;
const tokenFile = process.env.REMOTION_MCP_TOKEN_FILE;
if (!url || (!process.env.REMOTION_MCP_TOKEN && !tokenFile)) throw new Error('REMOTION_MCP_URL and REMOTION_MCP_TOKEN (or REMOTION_MCP_TOKEN_FILE) required');
const expandHome = p => p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
const token = process.env.REMOTION_MCP_TOKEN ?? fs.readFileSync(expandHome(tokenFile), 'utf8').trim();
const headers = {Authorization: `Bearer ${token}`};
const steps = [], artifacts = [];
let uploaded, info;
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const step = async (name, fn) => {
	try { const actual = await fn(); steps.push({name, status: 'passed', actual}); console.log(`✓ ${name}`); return actual; }
	catch (err) { steps.push({name, status: 'failed', error: String(err.message).replaceAll(token, '<token>')}); throw err; }
};
const client = new Client({name: 'linux-http-acceptance', version: expectedVersion});
const call = async (name, args) => {
	const result = await client.callTool({name, arguments: args});
	const value = result.structuredContent ?? JSON.parse(result.content.map(c => c.text ?? '').join('\n'));
	if (result.isError) throw new Error(JSON.stringify(value));
	return value;
};
const wait = async id => {
	const deadline = Date.now() + 15 * 60_000;
	for (;;) {
		const job = await call('get_render_job', {jobId: id, waitMs: 1000});
		assert(job.log.text === '', 'summary included logs');
		if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(job.status)) return job;
		assert(Date.now() < deadline, 'job timeout');
	}
};
const cli = args => JSON.parse(execFileSync(process.execPath, [path.join(repo, 'dist/client.js'), ...args], {encoding: 'utf8', env: {...process.env, REMOTION_MCP_URL: url, REMOTION_MCP_TOKEN: token}, maxBuffer: 1024 * 1024}));
const render = async (tool, args, filename) => {
	const submitted = await call(tool, {project: uploaded.project, entry: 'src/index.ts', compositionId: 'Basic', ...args});
	const job = await wait(submitted.jobId);
	assert(job.status === 'succeeded', JSON.stringify(job.error));
	assert(job.artifact.kind === 'download', 'not download delivery');
	const target = path.join(local, 'downloads', filename);
	const downloaded = cli(['pull', job.jobId, `--output=${target}`]);
	assert(downloaded.sha256 === job.artifact.sha256, 'download digest mismatch');
	assert((await sha256File(target)).sha256 === job.artifact.sha256, 'local digest mismatch');
	artifacts.push({jobId: job.jobId, artifact: job.artifact, local: target});
	return {job, target};
};
let error;
try {
	await client.connect(new StreamableHTTPClientTransport(new URL(url), {requestInit: {headers}}));
	await step('Linux client, Mac service, authenticated HTTP routes', async () => {
		assert(process.platform === 'linux', 'must run on Linux');
		info = await call('get_server_info', {});
		assert(info.platform.os === 'darwin' && info.server.version === expectedVersion, 'wrong server');
		assert((await fetch(transferUrl(url, '/projects'))).status === 401, 'upload route lacks auth');
		assert((await fetch(transferUrl(url, '/artifacts/unknown'))).status === 404, 'unknown public artifact should return 404');
		return {client: process.platform, node: process.version, service: info.server, storage: info.storage};
	});
	await step('Upload client-private source and assets by HTTP', async () => {
		const source = path.join(local, 'source');
		fs.cpSync(path.join(repo, 'tests/fixtures/basic'), source, {recursive: true, filter: file => !['node_modules', 'out'].includes(path.basename(file))});
		fs.writeFileSync(path.join(source, 'linux-only-marker.txt'), runId);
		uploaded = cli(['upload', source, `--name=http-${runId}`]);
		assert(uploaded.project.startsWith('upload:'), 'not an uploaded handle');
		fs.rmSync(source, {recursive: true});
		return {...uploaded, clientSource: source, removedBeforeRender: !fs.existsSync(source)};
	});
	await step('Prepare uploaded revision', async () => {
		const submitted = await call('prepare_project', {project: uploaded.project, entry: 'src/index.ts'});
		const job = await wait(submitted.jobId); assert(job.status === 'succeeded', JSON.stringify(job.error)); return job.jobId;
	});
	await step('List uploaded compositions', async () => {
		const result = await call('list_compositions', {project: uploaded.project, entry: 'src/index.ts'});
		assert(result.projectVersion === uploaded.projectVersion, 'uploaded source digest changed'); return result.compositions;
	});
	const still = await step('PNG render and client-private HTTP download', async () => {
		const item = await render('render_still', {frame: 10, output: 'out/preview.png'}, 'preview.png');
		const png = PNG.sync.read(fs.readFileSync(item.target), {checkCRC: true}); assert(png.width === 640 && png.height === 360, 'bad PNG'); return item;
	});
	await step('Same logical filename keeps both historical artifacts; client replaces locally', async () => {
		const item = await render('render_still', {frame: 45, output: 'out/preview.png'}, 'second.png');
		assert(item.job.artifact.downloadPath !== still.job.artifact.downloadPath, 'artifact path reused');
		assert(item.job.artifact.sha256 !== still.job.artifact.sha256, 'frame content unchanged');
		cli(['pull', item.job.jobId, `--output=${still.target}`, '--overwrite']);
		assert((await sha256File(still.target)).sha256 === item.job.artifact.sha256, 'local replacement mismatch');
		const old = path.join(local, 'downloads/history.png'); cli(['pull', still.job.jobId, `--output=${old}`]);
		assert((await sha256File(old)).sha256 === still.job.artifact.sha256, 'historical artifact changed'); artifacts.find(a => a.jobId === still.job.jobId).local = old; return {first: still.job.jobId, second: item.job.jobId};
	});
	for (const [codec, output, options] of [['h264', 'partial.mp4', {crf: 28, imageFormat: 'png', colorSpace: 'bt709', pixelFormat: 'yuv420p'}], ['prores', 'master.mov', {proResProfile: 'hq'}]]) {
		await step(`${codec} partial video, Linux ffprobe and full decode`, async () => {
			const item = await render('submit_render', {codec, frameRange: [35, 44], scale: 0.5, output: `out/${output}`, ...options}, output);
			const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', item.target], {encoding: 'utf8'}));
			assert(probe.streams.some(s => s.codec_name === codec && s.nb_read_frames === '10'), 'codec/frame mismatch');
			execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', item.target, '-f', 'null', '-'], {stdio: ['ignore', 'pipe', 'pipe']}); return item.job.artifact;
		});
	}
	await step('Contact sheet, caller order and actual software GPU evidence', async () => {
		const item = await render('render_contact_sheet', {frames: [45, 10], columns: 2, scale: 0.25, gl: 'swangle', output: 'out/sheet.png'}, 'sheet.png');
		const png = PNG.sync.read(fs.readFileSync(item.target), {checkCRC: true});
		assert(png.width === 320 && png.height === 114, 'sheet dimensions');
		const left = (41 * png.width + 17) * 4, right = (41 * png.width + 177) * 4;
		assert(png.data[left + 2] > 230 && png.data[left] < 25 && png.data[right] > 230 && png.data[right + 2] < 25, 'sheet frame order');
		assert(item.job.result.gpu.source === 'render-process' && item.job.result.gpu.acceleration === 'software', 'actual GPU evidence missing');
		return item.job.artifact;
	});
	await step('Range request and CLI download resume', async () => {
		const artifact = still.job.artifact;
		const response = await fetch(transferUrl(url, artifact.downloadPath), {headers: {Range: 'bytes=0-31'}});
		assert(response.status === 206, 'range unsupported by actual entry');
		const target = path.join(local, 'downloads/resumed.png');
		fs.writeFileSync(path.join(path.dirname(target), `.resumed.png.${artifact.artifactId}.partial`), Buffer.from(await response.arrayBuffer()));
		cli(['pull', still.job.jobId, `--output=${target}`]); assert((await sha256File(target)).sha256 === artifact.sha256, 'resume hash mismatch'); return {status: 206, sha256: artifact.sha256};
	});
	await step('Cache cleanup keeps downloadable artifacts and uploaded sources', async () => {
		const result = await call('cleanup_project', {project: uploaded.project}); assert(result.status === 'cleaned', 'cache not cleaned');
		for (const item of artifacts) {
			const destination = path.join(local, 'after-cleanup', item.jobId + path.extname(item.artifact.filename));
			cli(['pull', item.jobId, `--output=${destination}`]); assert((await sha256File(destination)).sha256 === item.artifact.sha256, 'cleanup damaged artifact');
		}
		const prepared = await call('prepare_project', {project: uploaded.project, entry: 'src/index.ts'}); assert((await wait(prepared.jobId)).status === 'succeeded', 'reprepare failed');
		await render('render_still', {frame: 10}, 'after-cleanup.png'); return result;
	});
	await step('Failed render leaves all previous downloadable artifacts intact', async () => {
		const submitted = await call('render_still', {project: uploaded.project, entry: 'src/index.ts', compositionId: 'Missing'});
		const failed = await wait(submitted.jobId); assert(failed.status === 'failed' && failed.artifact === null, 'invalid render was downloadable');
		const target = path.join(local, 'downloads/after-failure.png'); cli(['pull', still.job.jobId, `--output=${target}`]); assert((await sha256File(target)).sha256 === still.job.artifact.sha256, 'previous content damaged'); return {jobId: failed.jobId, status: failed.status};
	});
} catch (err) { error = String(err.message).replaceAll(token, '<token>'); console.error(error); }
finally { await client.close(); }
fs.mkdirSync(runDir, {recursive: true});
const result = {runId, featureId: 'F21', workflow: 'http-upload-download', status: error ? 'failed' : 'passed', clientPlatform: process.platform, serverPlatform: info?.platform, local, project: uploaded, steps, artifacts, error};
fs.writeFileSync(path.join(runDir, 'feature-results.json'), JSON.stringify(result, null, 2) + '\n');
console.log(`F21 HTTP ${result.status}: ${steps.filter(s => s.status === 'passed').length}/${steps.length}; record ${runDir}`);
process.exitCode = error ? 1 : 0;
