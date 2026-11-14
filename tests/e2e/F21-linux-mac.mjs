#!/usr/bin/env node
/**
 * F21 — Linux → Mac end-to-end acceptance. Run on the **Linux agent** from a checkout of
 * this repository (`npm ci && npm run build`; no Remotion is installed on Linux):
 *
 *   # First keep this SSH tunnel running in another Linux terminal:
 *   # ssh -N -L 127.0.0.1:9005:127.0.0.1:9005 YOUR_USER@<mac-host>
 *   REMOTION_MCP_URL=http://127.0.0.1:9005/mcp \
 *   REMOTION_MCP_TOKEN=<token> \
 *   npm run test:e2e:shared
 *
 * Optional: F21_LOCAL_ROOT (default ~/work/project, the shared root as seen on Linux),
 * F21_PROJECT_ROOT (default ~/work/project, the same root as named in MCP calls),
 * F21_PROJECT_NAME (default remotion-mcp-f21-<timestamp>), F21_RUN_ID, F21_KEEP_PROJECT=1.
 *
 * Steps (plan §4 F21): Linux creates the fixture with a unique marker → the Mac reads the
 * same digest via MCP → prepare → compositions → still → MP4 → Linux verifies/decodes the
 * artifacts → cleanup → artifacts kept → produce again. Writes docs/verification/<run-id>/.
 * The status is `passed` only against a darwin server; anything else is `blocked`.
 */
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {PNG} from 'pngjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = os.homedir();
const expandHome = (p) => (p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p);

const url = process.env.REMOTION_MCP_URL ?? '';
const token = process.env.REMOTION_MCP_TOKEN ?? (process.env.REMOTION_MCP_TOKEN_FILE ? fs.readFileSync(expandHome(process.env.REMOTION_MCP_TOKEN_FILE), 'utf8').trim() : '');
const localRoot = expandHome(process.env.F21_LOCAL_ROOT ?? '~/work/project');
const projectRoot = (process.env.F21_PROJECT_ROOT ?? '~/work/project').replace(/\/+$/, '');
const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const name = process.env.F21_PROJECT_NAME ?? `remotion-mcp-f21-${stamp.toLowerCase()}`;
const project = `${projectRoot}/${name}`;
const projectAbs = path.join(localRoot, name);
const runId = process.env.F21_RUN_ID ?? `${stamp}-F21-e2e`;
const runDir = path.join(REPO, 'docs', 'verification', runId);

const redact = (text) => String(text).split(HOME).join('~').split(token || '\0no-token\0').join('<token>');
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tryExec = (cmd, args) => {
	try {
		return execFileSync(cmd, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();
	} catch {
		return null;
	}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const steps = [];
const blockers = [];
const artifacts = [];
const step = async (title, expected, fn) => {
	const t0 = Date.now();
	try {
		const actual = await fn();
		steps.push({title, expected, actual: redact(typeof actual === 'string' ? actual : JSON.stringify(actual)), status: 'passed', durationMs: Date.now() - t0});
		console.log(`✓ ${title}`);
		return actual;
	} catch (err) {
		steps.push({title, expected, actual: redact(err?.stack ?? err), status: 'failed', durationMs: Date.now() - t0});
		console.log(`✗ ${title}\n  ${redact(err?.message ?? err)}`);
		throw err;
	}
};
const assert = (cond, message) => {
	if (!cond) throw new Error(message);
};

// ------------------------------------------------------------------ MCP helpers

let client;
const connect = async () => {
	const c = new Client({name: 'remotion-mcp-f21', version: '0.0.0'});
	await c.connect(new StreamableHTTPClientTransport(new URL(url), {requestInit: {headers: {Authorization: `Bearer ${token}`}}}));
	return c;
};
const call = async (tool, args = {}) => {
	if (['render_still', 'submit_render', 'render_contact_sheet'].includes(tool)) args = {delivery: 'shared', ...args};
	const res = await client.callTool({name: tool, arguments: args});
	const text = res.content.map((c) => c.text).join('\n');
	return {isError: Boolean(res.isError), data: res.structuredContent ?? JSON.parse(text), text};
};
const waitForJob = async (jobId, {onPoll, timeoutMs = 60 * 60_000} = {}) => {
	const deadline = Date.now() + timeoutMs;
	let revision;
	for (;;) {
		const res = await call('get_render_job', {jobId, waitMs: 1000, ...(revision === undefined ? {} : {sinceRevision: revision})});
		assert(!res.isError, `get_render_job failed: ${res.text}`);
		assert(res.data.view === 'summary' && res.data.log.text === '', 'polling unexpectedly returned logs');
		revision = res.data.revision;
		onPoll?.(res.data);
		if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(res.data.status)) {
			return (await call('get_render_job', {jobId, view: 'details', maxLogBytes: 1})).data;
		}
		assert(Date.now() < deadline, `job ${jobId} did not finish in time`);
	}
};
const succeeded = (job) => {
	assert(job.status === 'succeeded', `job ${job.jobId} ${job.status}: ${JSON.stringify(job.error)}`);
	return job;
};

/** Same digest as the service's snapshot (dist/snapshot.js), computed on the Linux side. */
const localDigest = async () => {
	const {takeSnapshot} = await import(path.join(REPO, 'dist', 'snapshot.js'));
	const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'f21-snapshot-'));
	try {
		const snap = await takeSnapshot({projectAbs, destDir: path.join(dest, 's'), limits: {maxFiles: 20_000, maxBytes: 2 * 1024 ** 3}});
		return snap.digest;
	} finally {
		fs.rmSync(dest, {recursive: true, force: true});
	}
};

const pixel = (png, x, y) => {
	const i = (png.width * y + x) * 4;
	return [png.data[i], png.data[i + 1], png.data[i + 2]];
};
const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) <= 24);

// ------------------------------------------------------------------ flow

let serverInfo = null;
const linux = {
	platform: process.platform,
	arch: process.arch,
	osRelease: os.release(),
	node: process.version,
	globalRemotion: tryExec('sh', ['-c', 'command -v remotion']) ? 'present' : 'absent',
	ffprobe: tryExec('ffprobe', ['-version'])?.split('\n')[0] ?? null,
	ffmpeg: tryExec('ffmpeg', ['-version'])?.split('\n')[0] ?? null,
	sharedFs: tryExec('findmnt', ['-n', '-o', 'FSTYPE,SOURCE', '-T', localRoot]) ?? tryExec('stat', ['-f', '-c', '%T', localRoot]) ?? tryExec('stat', ['-f', '%T', localRoot]),
};

let failed = false;
const run = async () => {
	if (!url || !token) {
		blockers.push('REMOTION_MCP_URL and REMOTION_MCP_TOKEN (or REMOTION_MCP_TOKEN_FILE) are required');
		return;
	}
	if (process.platform !== 'linux') blockers.push(`the agent side must be Linux; this is ${process.platform}`);
	if (!fs.existsSync(path.join(REPO, 'dist', 'snapshot.js'))) throw new Error('run `npm run build` first');

	const marker = crypto.randomBytes(16).toString('hex');
	await step('Linux creates the fixture with a unique marker', `${project} exists with f21-marker.txt`, () => {
		assert(fs.existsSync(localRoot), `shared root ${localRoot} does not exist on Linux`);
		assert(!fs.existsSync(projectAbs), `${projectAbs} already exists`);
		fs.cpSync(path.join(REPO, 'tests', 'fixtures', 'basic'), projectAbs, {
			recursive: true,
			filter: (src) => !['node_modules', 'out', '.remotion'].includes(path.basename(src)),
		});
		fs.writeFileSync(path.join(projectAbs, 'f21-marker.txt'), `${marker}\n`);
		// Trap: a Linux "dependency binary" in the shared tree. It must never run.
		const bin = path.join(projectAbs, 'node_modules', '.bin');
		fs.mkdirSync(bin, {recursive: true});
		fs.writeFileSync(path.join(bin, 'remotion'), `#!/bin/sh\ntouch "$(dirname "$0")/../../LINUX-BINARY-EXECUTED"\nexit 1\n`, {mode: 0o755});
		return {marker, markerSha256: sha256(path.join(projectAbs, 'f21-marker.txt'))};
	});

	const digest = await step('Linux computes the project digest', 'sha256 snapshot digest', localDigest);

	client = await connect();
	serverInfo = await step('get_server_info over authenticated MCP', 'server reports darwin and its CPU arch', async () => {
		const info = await call('get_server_info');
		assert(!info.isError, info.text);
		if (info.data.platform.os !== 'darwin') blockers.push(`the service reports ${info.data.platform.os}, not darwin`);
		return info.data;
	});

	await step('Unauthenticated request is refused', 'HTTP 401', async () => {
		const res = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream'}, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'});
		assert(res.status === 401, `got HTTP ${res.status}`);
		return `HTTP ${res.status}`;
	});

	const prepare = async (label) =>
		step(label, 'prepare_project succeeded on the Mac with the same digest', async () => {
			const sub = await call('prepare_project', {project, entry: 'src/index.ts'});
			assert(!sub.isError, sub.text);
			const job = succeeded(await waitForJob(sub.data.jobId));
			assert(job.result.projectVersion === digest, `Mac digest ${job.result.projectVersion} != Linux digest ${digest}`);
			return {jobId: job.jobId, projectVersion: job.result.projectVersion, runtime: job.result.runtime, versions: job.result.versions, dependenciesReused: job.result.dependenciesReused, browser: job.result.browser};
		});
	const prepared = await prepare('Mac reads the same project and prepares it');
	if (prepared.runtime.platform !== 'darwin') blockers.push(`dependencies were installed for ${prepared.runtime.platform}`);

	await step('list_compositions', 'Basic 640x360@30 60f, Dynamic', async () => {
		const res = await call('list_compositions', {project, entry: 'src/index.ts'});
		assert(!res.isError, res.text);
		const basic = res.data.compositions.find((c) => c.id === 'Basic');
		assert(basic && basic.width === 640 && basic.height === 360 && basic.fps === 30 && basic.durationInFrames === 60, JSON.stringify(res.data.compositions));
		assert(res.data.projectVersion === digest, 'digest mismatch');
		return res.data.compositions;
	});

	const verifyStill = (rel, job) => {
		const file = path.join(projectAbs, rel);
		assert(sha256(file) === job.artifact.sha256, 'sha256 differs between Linux and the job record');
		const png = PNG.sync.read(fs.readFileSync(file));
		assert(png.width === 640 && png.height === 360, `size ${png.width}x${png.height}`);
		assert(near(pixel(png, 70, 70), [255, 0, 0]), `marker pixel ${pixel(png, 70, 70)}`);
		artifacts.push({path: `${project}/${rel}`, bytes: job.artifact.bytes, sha256: job.artifact.sha256, media: job.artifact.media});
		return {artifact: job.artifact, linuxSha256: sha256(file)};
	};

	await step('render_still frame 10, Linux decodes the PNG', 'PNG 640x360, red marker, sha256 matches', async () => {
		const sub = await call('render_still', {project, entry: 'src/index.ts', compositionId: 'Basic', frame: 10, output: 'out/f21-still.png'});
		assert(!sub.isError, sub.text);
		return verifyStill('out/f21-still.png', succeeded(await waitForJob(sub.data.jobId)));
	});

	await step('submit_render MP4; Linux watches visibility during publish', 'final name only appears complete; H.264 60 frames, AAC; full decode ok', async () => {
		const rel = 'out/f21-video.mp4';
		const file = path.join(projectAbs, rel);
		const seenSizes = new Set();
		const seenNames = new Set();
		let watching = true;
		const watcher = (async () => {
			while (watching) {
				try {
					seenSizes.add(fs.statSync(file).size);
				} catch {
					// not yet visible
				}
				for (const n of fs.existsSync(path.join(projectAbs, 'out')) ? fs.readdirSync(path.join(projectAbs, 'out')) : []) seenNames.add(n);
				await sleep(20);
			}
		})();
		const t0 = Date.now();
		const sub = await call('submit_render', {project, entry: 'src/index.ts', compositionId: 'Basic', output: rel});
		const submitMs = Date.now() - t0;
		assert(!sub.isError, sub.text);
		const phases = [];
		const job = succeeded(
			await waitForJob(sub.data.jobId, {
				onPoll: (j) => {
					if (j.phase && phases.at(-1) !== j.phase) phases.push(j.phase);
				},
			}),
		);
		await sleep(500);
		watching = false;
		await watcher;
		assert([...seenSizes].every((s) => s === job.artifact.bytes), `final name was visible with sizes ${[...seenSizes]}`);
		assert(sha256(file) === job.artifact.sha256, 'sha256 differs between Linux and the job record');
		const media = job.artifact.media;
		assert(media.videoCodec === 'h264' && media.frames === 60 && media.width === 640 && media.height === 360 && media.audioCodec === 'aac', JSON.stringify(media));
		const linuxCheck = {};
		if (linux.ffprobe) {
			const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,codec_name,nb_read_frames', '-of', 'json', file], {encoding: 'utf8'}));
			linuxCheck.ffprobe = probe.streams;
			assert(probe.streams.some((s) => s.codec_type === 'video' && s.codec_name === 'h264' && s.nb_read_frames === '60'), 'Linux ffprobe disagrees');
		} else {
			blockers.push('ffprobe is not installed on Linux; the MP4 could not be checked independently');
		}
		if (linux.ffmpeg) {
			const out = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
			linuxCheck.fullDecode = out.trim() === '' ? 'ok' : out;
			assert(out.trim() === '', `decode errors: ${out}`);
		} else {
			blockers.push('ffmpeg is not installed on Linux; the MP4 could not be decoded (played) on Linux');
		}
		artifacts.push({path: `${project}/${rel}`, bytes: job.artifact.bytes, sha256: job.artifact.sha256, media});
		return {submitMs, phases, visibleSizes: [...seenSizes], namesSeenInOut: [...seenNames].sort(), media, linuxCheck};
	});

	await step('Partial MP4 and ProRes MOV', 'selected frames and codecs decode on Linux', async () => {
		const results = [];
		for (const [rel, options, codec] of [
			['out/f21-partial.mp4', {frameRange: [35, 44], scale: 0.5, crf: 28, pixelFormat: 'yuv420p', colorSpace: 'bt709', imageFormat: 'png'}, 'h264'],
			['out/f21-master.mov', {codec: 'prores', proResProfile: 'hq', frameRange: [35, 44], scale: 0.5}, 'prores'],
		]) {
			const sub = await call('submit_render', {project, entry: 'src/index.ts', compositionId: 'Basic', output: rel, ...options});
			assert(!sub.isError, sub.text);
			const job = succeeded(await waitForJob(sub.data.jobId));
			const file = path.join(projectAbs, rel);
			assert(sha256(file) === job.artifact.sha256, 'cross-host digest mismatch');
			assert(job.artifact.media.frames === 10 && job.artifact.media.width === 320 && job.artifact.media.height === 180, 'range/scale mismatch');
			if (linux.ffprobe) {
				const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', file], {encoding: 'utf8'}));
				assert(probe.streams.some(s => s.codec_name === codec && s.nb_read_frames === '10'), 'Linux codec/frame check failed');
			}
			if (linux.ffmpeg) execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-f', 'null', '-'], {stdio: ['ignore', 'pipe', 'pipe']});
			artifacts.push({path: `${project}/${rel}`, ...job.artifact});
			results.push({output: rel, media: job.artifact.media, timing: job.timing});
		}
		return results;
	});

	await step('Contact sheet and actual browser GPU report', 'caller order visible on Linux, actual process evidence', async () => {
		const rel = 'out/f21-sheet.png';
		const sub = await call('render_contact_sheet', {project, entry: 'src/index.ts', compositionId: 'Basic', frames: [45, 10], columns: 2, scale: 0.25, gl: 'swangle', output: rel});
		assert(!sub.isError, sub.text);
		const job = succeeded(await waitForJob(sub.data.jobId));
		const file = path.join(projectAbs, rel);
		assert(sha256(file) === job.artifact.sha256, 'sheet digest mismatch');
		const png = PNG.sync.read(fs.readFileSync(file), {checkCRC: true});
		assert(png.width === 320 && png.height === 114, 'sheet dimensions mismatch');
		assert(near(pixel(png, 17, 41), [0, 0, 255]) && near(pixel(png, 177, 41), [255, 0, 0]), 'sheet frame order mismatch');
		assert(job.result.gpu.source === 'render-process' && job.result.gpu.acceleration === 'software', 'actual swangle evidence missing');
		artifacts.push({path: `${project}/${rel}`, ...job.artifact});
		return {cells: job.result.cells, gpu: job.result.gpu};
	});

	try {
		await step('Overwrite visibility across the share', 'only the complete old/new file is observed, failures preserve it', async () => {
			const rel = 'out/f21-replace.png';
			const file = path.join(projectAbs, rel);
			fs.writeFileSync(file, 'previous artifact');
			const oldHash = sha256(file);
			const sub = await call('render_still', {project, entry: 'src/index.ts', compositionId: 'Basic', frame: 45, output: rel, overwrite: true});
			assert(!sub.isError, sub.text);
			const observed = new Set([oldHash]);
			const transitions = [];
			const observe = () => {
				let value;
				try { value = sha256(file); } catch (err) { value = `error:${err.code ?? err.message}`; }
				observed.add(value);
				if (transitions.at(-1)?.value !== value) transitions.push({at: new Date().toISOString(), value});
			};
			observe();
			const watcher = setInterval(observe, 10);
			let job;
			try { job = succeeded(await waitForJob(sub.data.jobId)); } finally { clearInterval(watcher); }
			observe();
			const visibleAtSuccess = transitions.at(-1).value;
			const visibility = {jobId: job.jobId, oldHash, newHash: job.artifact.sha256, visibleAtSuccess, observed: [...observed], transitions};
			fs.mkdirSync(runDir, {recursive: true});
			fs.writeFileSync(path.join(runDir, 'overwrite-visibility.json'), JSON.stringify(visibility, null, 2) + '\n');
			artifacts.push({path: `${project}/${rel}`, ...job.artifact});
			// Check failure preservation independently even when this share fails visibility.
			const bad = await call('render_still', {project, entry: 'src/index.ts', compositionId: 'DoesNotExist', output: rel, overwrite: true});
			assert(!bad.isError, bad.text);
			assert((await waitForJob(bad.data.jobId)).status === 'failed', 'missing composition did not fail');
			visibility.failedReplacementJobId = bad.data.jobId;
			visibility.preservedAfterFailure = sha256(file) === job.artifact.sha256;
			fs.writeFileSync(path.join(runDir, 'overwrite-visibility.json'), JSON.stringify(visibility, null, 2) + '\n');
			assert(visibility.preservedAfterFailure, 'failed replacement damaged previous artifact');
			assert([...observed].every(hash => hash === oldHash || hash === job.artifact.sha256), `partial/missing output observed during overwrite: ${JSON.stringify(visibility)}`);
			assert(visibleAtSuccess === job.artifact.sha256, 'new artifact not visible after success');
			return visibility;
		});
	} catch {
		// Preserve the failed step and failing exit status while completing the independent
		// cleanup/re-prepare checks. Never suppress an overwrite visibility failure.
		failed = true;
	}

	const before = artifacts.map((a) => ({...a}));
	await step('cleanup_project', 'cleaned, reclaimedBytes > 0; shared artifacts unchanged', async () => {
		const res = await call('cleanup_project', {project});
		assert(!res.isError, res.text);
		assert(res.data.status === 'cleaned' && res.data.reclaimedBytes > 0, JSON.stringify(res.data));
		for (const a of before) {
			const rel = a.path.slice(project.length + 1);
			assert(sha256(path.join(projectAbs, rel)) === a.sha256, `${a.path} changed after cleanup`);
		}
		const again = await call('cleanup_project', {project});
		assert(again.data.status === 'nothing_to_clean', JSON.stringify(again.data));
		const notReady = await call('list_compositions', {project, entry: 'src/index.ts'});
		assert(notReady.data.error?.code === 'PROJECT_NOT_READY', notReady.text);
		return {first: res.data, second: again.data.status};
	});

	await prepare('Prepare again after cleanup');
	await step('Produce again after cleanup', 'still renders and decodes', async () => {
		const sub = await call('render_still', {project, entry: 'src/index.ts', compositionId: 'Basic', frame: 10, output: 'out/f21-still-again.png'});
		return verifyStill('out/f21-still-again.png', succeeded(await waitForJob(sub.data.jobId)));
	});

	await step('No Linux dependency binary was executed', 'trap file absent', () => {
		assert(!fs.existsSync(path.join(projectAbs, 'LINUX-BINARY-EXECUTED')), 'the Linux node_modules/.bin/remotion trap was executed');
		return 'not executed';
	});
};

try {
	await run();
} catch {
	failed = true;
} finally {
	await client?.close().catch(() => undefined);
}

if (!process.env.F21_KEEP_PROJECT && fs.existsSync(projectAbs)) {
	// Keep the produced artifacts (they are the evidence); remove only the trap.
	fs.rmSync(path.join(projectAbs, 'node_modules'), {recursive: true, force: true});
}

const status = failed ? 'failed' : blockers.length || steps.length === 0 ? 'blocked' : 'passed';
fs.mkdirSync(runDir, {recursive: true});
const server = serverInfo
	? {platform: serverInfo.platform, server: serverInfo.server, toolchain: serverInfo.toolchain, browser: serverInfo.browser, storage: serverInfo.storage, allowedRoots: serverInfo.allowedRoots, limits: serverInfo.limits}
	: null;
const environment = {runId, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), linuxAgent: linux, macService: server, url: url ? new URL(url).origin.replace(/\/\/[^:/]+/, '//<mac-host>') : null, project};
const result = {
	featureId: 'F21',
	name: 'Linux → Mac 全流程',
	status,
	reasons: failed ? ['a step failed'] : blockers,
	environment: {required: 'Linux + Mac + 实际共享目录', actual: `linux agent ${linux.platform}-${linux.arch} → service ${server?.platform?.os ?? 'unreachable'}-${server?.platform?.arch ?? '?'}`},
	command: 'npm run test:e2e:shared',
	expected: '实际完成跨主机制作和清理',
	actual: `${steps.filter((s) => s.status === 'passed').length}/${steps.length} steps passed`,
	checks: steps,
	evidence: artifacts.map((a) => ({path: a.path, sha256: a.sha256})),
};
fs.writeFileSync(path.join(runDir, 'feature-results.json'), JSON.stringify({runId, generatedAt: new Date().toISOString(), statusVocabulary: ['not_run', 'passed', 'failed', 'blocked'], results: [result]}, null, 2) + '\n');
fs.writeFileSync(path.join(runDir, 'environment.json'), redact(JSON.stringify(environment, null, 2)) + '\n');
fs.writeFileSync(
	path.join(runDir, 'commands-and-results.md'),
	redact(`# F21 Linux → Mac run ${runId}

- Command: \`REMOTION_MCP_URL=… REMOTION_MCP_TOKEN=… npm run test:e2e:shared\`
- Linux agent: ${linux.platform}-${linux.arch} ${linux.osRelease}, Node ${linux.node}, global remotion ${linux.globalRemotion}
- Shared directory on Linux: ${linux.sharedFs ?? 'unknown'}
- Mac service: ${server ? `${server.platform.os} ${server.platform.release} ${server.platform.arch} (${server.platform.cpuModel})` : 'not reached'}
- Project (as named in MCP calls): \`${project}\`
- **Status: ${status}**${result.reasons.length ? ` — ${result.reasons.join('; ')}` : ''}

| # | Step | Expected | Status | Actual |
| --- | --- | --- | --- | --- |
${steps.map((s, i) => `| ${i + 1} | ${s.title} | ${s.expected} | ${s.status} | ${s.actual.replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 600)} |`).join('\n')}
`),
);
fs.writeFileSync(path.join(runDir, 'artifacts.json'), JSON.stringify({runId, artifacts}, null, 2) + '\n');
console.log(`\nF21 ${status}${result.reasons.length ? `: ${result.reasons.join('; ')}` : ''}\nRecord: ${path.relative(REPO, runDir)}/`);
process.exit(status === 'failed' ? 1 : 0);
