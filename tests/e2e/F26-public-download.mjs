#!/usr/bin/env node
/**
 * Run on Linux: npm run test:e2e:download. Deliberately never reads MCP credentials.
 * REMOTION_DOWNLOAD_BASE=http://<host>:<port> (service origin, no /mcp)
 * F26_ARTIFACT_RECORD=docs/verification/<F21 run>/feature-results.json (from npm run test:e2e)
 * Needs curl and ffmpeg on Linux. Optional F26_RUN_DIR for the result record.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';

const base = process.env.REMOTION_DOWNLOAD_BASE;
const recordFile = process.env.F26_ARTIFACT_RECORD;
if (!base || !recordFile || process.platform !== 'linux') throw new Error('Run on Linux with REMOTION_DOWNLOAD_BASE and F26_ARTIFACT_RECORD');
const runDir = process.env.F26_RUN_DIR ?? path.join(os.tmpdir(), 'remotion-public-download-record');
const local = fs.mkdtempSync(path.join(os.tmpdir(), 'remotion-public-download-'));
const source = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
const steps = [];
const check = (ok, message) => { if (!ok) throw new Error(message); };
// -q is first, disabling ~/.curlrc so credentials cannot be inherited from curl config.
const curl = args => execFileSync('curl', ['-q', '--silent', '--show-error', ...args], {encoding: 'utf8'}).trim();
const status = (route, method = 'GET') => Number(curl(['--output', '/dev/null', '--write-out', '%{http_code}', '--request', method, base.replace(/\/$/, '') + route]));
const step = (name, fn) => { try { const actual = fn(); steps.push({name, status: 'passed', actual}); console.log(`✓ ${name}`); return actual; } catch (e) { steps.push({name, status: 'failed', error: e.message}); throw e; } };
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
let error;
try {
	step('MCP, deletion and non-read artifact methods still require authentication; upload is public', () => {
		const checks = [['/mcp', 'POST'], ['/projects/unknown/revision', 'DELETE'], [source.artifacts[0].artifact.downloadPath, 'POST']].map(([route, method]) => ({route, method, status: status(route, method)}));
		check(status('/projects?name=test', 'POST') === 415, 'anonymous upload must reach content-type validation');
		check(checks.every(c => c.status === 401), 'protected route did not return 401'); return checks;
	});
	for (const [i, item] of source.artifacts.entries()) {
		step(`Anonymous curl download, digest and full decode: ${i}-${item.artifact.filename}`, () => {
			const a = item.artifact, target = path.join(local, `${i}-${a.filename}`), url = base.replace(/\/$/, '') + a.downloadPath;
			const code = Number(curl(['--fail', '--output', target, '--write-out', '%{http_code}', url]));
			check(code === 200 && fs.statSync(target).size === a.bytes && digest(target) === a.sha256, 'HTTP status, size or digest mismatch');
			execFileSync('ffmpeg', ['-v', 'error', '-i', target, '-f', 'null', '-'], {stdio: 'pipe'});
			return {jobId: item.jobId, path: target, status: code, bytes: a.bytes, sha256: a.sha256};
		});
	}
	step('Anonymous HEAD, Range and If-Range remain available', () => {
		const a = source.artifacts[0].artifact, url = base.replace(/\/$/, '') + a.downloadPath;
		const header = curl(['--head', url]); check(/^HTTP\/\S+ 200/m.test(header) && new RegExp(`content-length: ${a.bytes}`, 'i').test(header), 'HEAD mismatch');
		const part = path.join(local, 'range.part');
		const code = Number(curl(['--fail', '--header', 'Range: bytes=0-31', '--header', `If-Range: "${a.sha256}"`, '--output', part, '--write-out', '%{http_code}', url]));
		check(code === 206 && fs.statSync(part).size === 32, 'range mismatch');
		check(status('/artifacts/unknown') === 404, 'unknown artifact must be 404'); return {head: 200, range: code, bytes: 32, unknown: 404};
	});
} catch (e) { error = e.message; console.error(error); }
fs.mkdirSync(runDir, {recursive: true});
const record = {at: new Date().toISOString(),featureId: 'F26', status: error ? 'failed' : 'passed', workflow: 'anonymous-http-download', clientPlatform: process.platform, base, local, steps, error};
fs.writeFileSync(path.join(runDir, 'feature-results.json'), JSON.stringify(record, null, 2) + '\n');
console.log(`${record.status}: ${steps.filter(s => s.status === 'passed').length}/${steps.length}; ${runDir}`);
process.exitCode = error ? 1 : 0;
