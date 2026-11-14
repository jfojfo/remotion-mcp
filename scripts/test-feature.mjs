#!/usr/bin/env node
/**
 * Feature test entry point: `npm run test:feature -- F04` (or `F10-F14`, `F04,F06`, nothing = all automated features).
 *
 * Runs the selected tests/features/Fxx-*.test.ts with vitest against the built server and
 * writes docs/verification/<run-id>/{feature-results.json, environment.json,
 * commands-and-results.md, artifacts.json}. Statuses follow the plan: a feature whose
 * acceptance needs a real Mac (or cross-host setup) is `blocked` elsewhere, and a feature
 * is never `passed` while one of its dependencies is not.
 *
 * Flags: --run-id=<id>  --no-record  --keep-sandboxes  --skip-build  --allow-browser-download
 */
import {execFileSync, spawn} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {FEATURES, STATUSES, featureById, parseFeatureArgs, resolveStatus} from './features.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FEATURE_TESTS = path.join(REPO, 'tests', 'features');
const VERIFICATION = path.join(REPO, 'docs', 'verification');
const TMP_ROOT = process.env.REMOTION_MCP_TEST_TMP ?? path.join(os.tmpdir(), 'remotion-mcp-tests');
const HOME = os.homedir();

const argv = process.argv.slice(2);
const flags = new Map(
	argv
		.filter((a) => a.startsWith('--'))
		.map((a) => {
			const [k, ...v] = a.slice(2).split('=');
			return [k, v.length ? v.join('=') : true];
		}),
);
const positional = argv.filter((a) => !a.startsWith('--'));

const testFiles = new Map(
	fs
		.readdirSync(FEATURE_TESTS)
		.filter((n) => /^F\d{2}-.*\.test\.ts$/.test(n))
		.map((n) => [n.slice(0, 3), path.join(FEATURE_TESTS, n)]),
);

let selected;
try {
	selected = parseFeatureArgs(positional, {allIds: [...testFiles.keys()].sort()});
} catch (err) {
	console.error(String(err.message));
	process.exit(2);
}
const notAutomated = selected.filter((id) => !testFiles.has(id));
for (const id of notAutomated) {
	const hint = id === 'F21' ? 'run `npm run test:e2e:http` on the Linux agent against the Mac service' : id === 'F22' ? 'follow tests/acceptance/F22-documentation.md' : 'no test file';
	console.warn(`${id} has no feature test (${hint}); it is recorded as not_run.`);
}
const runIds = selected.filter((id) => testFiles.has(id));

const redact = (text) =>
	text
		.split(TMP_ROOT)
		.join('<test-tmp>')
		.split(REPO)
		.join('<repo>')
		.split(HOME)
		.join('~');

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tryExec = (cmd, args) => {
	try {
		return execFileSync(cmd, args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
	} catch {
		return null;
	}
};

// ------------------------------------------------------------------ preflight

if (!flags.has('skip-build')) {
	console.log('> npm run build');
	execFileSync('npm', ['run', 'build', '--silent'], {cwd: REPO, stdio: 'inherit'});
}

const browserFromEnv = process.env.REMOTION_MCP_TEST_BROWSER ?? null;
const sharedBrowser = path.join(TMP_ROOT, 'browser-cache', `${process.platform}-${process.arch}`);
const browserNeeded = runIds.some((id) => id >= 'F07');
if (browserNeeded && !browserFromEnv && !fs.existsSync(sharedBrowser) && !flags.has('allow-browser-download')) {
	console.error(
		`The managed browser test cache is missing (${redact(sharedBrowser)}).\n` +
			'Run `node scripts/seed-test-browser.mjs` once, set REMOTION_MCP_TEST_BROWSER=/abs/path/to/chrome,\n' +
			'or pass --allow-browser-download to let every sandbox download its own browser.',
	);
	process.exit(2);
}

const startedAt = new Date();
const runId =
	typeof flags.get('run-id') === 'string'
		? flags.get('run-id')
		: `${startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${process.platform}-${process.arch}`;
const record = !flags.has('no-record');
const runDir = path.join(VERIFICATION, runId);
const scratch = record ? runDir : fs.mkdtempSync(path.join(os.tmpdir(), 'remotion-mcp-run-'));
fs.mkdirSync(scratch, {recursive: true});

fs.mkdirSync(TMP_ROOT, {recursive: true});
const sandboxesBefore = new Set(fs.readdirSync(TMP_ROOT));

// ------------------------------------------------------------------ run vitest

const reportFile = path.join(scratch, 'vitest-report.json');
const vitestArgs = [
	path.join(REPO, 'node_modules', 'vitest', 'vitest.mjs'),
	'run',
	...runIds.map((id) => path.relative(REPO, testFiles.get(id))),
	'--reporter=default',
	'--reporter=json',
	`--outputFile.json=${reportFile}`,
];
const displayCommand = `npm run test:feature -- ${positional.join(' ') || '(all)'}`;
console.log(`> vitest run ${runIds.map((id) => path.basename(testFiles.get(id))).join(' ')}`);

let consoleOutput = '';
const exitCode = runIds.length
	? await new Promise((resolve) => {
			const child = spawn(process.execPath, vitestArgs, {cwd: REPO, env: process.env, stdio: ['ignore', 'pipe', 'pipe']});
			for (const stream of [child.stdout, child.stderr]) {
				stream.on('data', (chunk) => {
					consoleOutput += chunk;
					process.stdout.write(chunk);
				});
			}
			child.on('close', (code) => resolve(code ?? 1));
		})
	: 0;
const finishedAt = new Date();

// ------------------------------------------------------------------ evaluate

const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : {testResults: []};
const checksByFeature = new Map();
for (const file of report.testResults ?? []) {
	const id = path.basename(file.name).slice(0, 3);
	const checks = (file.assertionResults ?? []).map((a) => ({
		title: a.title,
		status: a.status === 'pending' || a.status === 'todo' ? 'skipped' : a.status,
		durationMs: a.duration == null ? null : Math.round(a.duration),
		failure: a.failureMessages?.length ? redact(a.failureMessages.join('\n')).slice(0, 4000) : undefined,
	}));
	if (file.status === 'failed' && !checks.some((c) => c.status === 'failed')) {
		checks.push({title: '(test file setup)', status: 'failed', durationMs: null, failure: redact(file.message ?? 'test file failed').slice(0, 4000)});
	}
	checksByFeature.set(id, {file: file.name, checks});
}

const ownStatus = (id) => {
	const entry = checksByFeature.get(id);
	if (!entry) return runIds.includes(id) && exitCode !== 0 ? 'failed' : 'not_run';
	if (entry.checks.some((c) => c.status === 'failed')) return 'failed';
	if (entry.checks.some((c) => c.status === 'passed')) return 'passed';
	return 'not_run';
};

/** Latest recorded status of a feature that was not part of this run. */
const previousStatus = (id) => {
	if (!fs.existsSync(VERIFICATION)) return {status: 'not_run', runId: null};
	const runs = fs
		.readdirSync(VERIFICATION)
		.filter((d) => d !== runId && fs.existsSync(path.join(VERIFICATION, d, 'feature-results.json')))
		.sort()
		.reverse();
	for (const d of runs) {
		try {
			const prev = JSON.parse(fs.readFileSync(path.join(VERIFICATION, d, 'feature-results.json'), 'utf8'));
			const r = prev.results?.find((x) => x.featureId === id && x.status !== 'not_run');
			if (r) return {status: r.status, runId: d};
		} catch {
			// ignore unreadable records
		}
	}
	return {status: 'not_run', runId: null};
};

const final = new Map();
const statusOf = (id) => {
	if (final.has(id)) return final.get(id).status;
	if (selected.includes(id)) return compute(id).status;
	return previousStatus(id).status;
};
const compute = (id) => {
	if (final.has(id)) return final.get(id);
	const feature = featureById(id);
	const own = ownStatus(id);
	const resolved = resolveStatus(feature, own, {platform: process.platform, statusOf});
	const value = {own, ...resolved};
	final.set(id, value);
	return value;
};
for (const id of selected) compute(id);

const relRepo = (p) => path.relative(REPO, p).split(path.sep).join('/');
const results = FEATURES.map((feature) => {
	const id = feature.id;
	if (!selected.includes(id)) {
		return {featureId: id, name: feature.name, status: 'not_run', reasons: ['not selected in this run'], ownChecks: null};
	}
	const {own, status, reasons} = final.get(id);
	const entry = checksByFeature.get(id);
	const checks = entry?.checks ?? [];
	const count = (s) => checks.filter((c) => c.status === s).length;
	const evidence = [];
	if (entry) evidence.push({path: relRepo(entry.file), sha256: sha256(entry.file)});
	if (record && fs.existsSync(reportFile)) evidence.push({path: relRepo(reportFile)});
	return {
		featureId: id,
		name: feature.name,
		status,
		reasons,
		environment: {required: feature.env, requires: feature.requires, actual: `${process.platform}-${process.arch}`},
		command: displayCommand,
		expected: feature.goal,
		actual: entry
			? `${count('passed')} passed, ${count('failed')} failed, ${count('skipped')} skipped on ${process.platform}-${process.arch}`
			: 'no automated checks executed',
		ownChecks: {status: own, passed: count('passed'), failed: count('failed'), skipped: count('skipped')},
		checks,
		evidence,
	};
});

for (const r of results) {
	if (!STATUSES.includes(r.status)) throw new Error(`invalid status ${r.status}`);
}

// ------------------------------------------------------------------ cleanup sandboxes

if (!flags.has('keep-sandboxes')) {
	for (const name of fs.readdirSync(TMP_ROOT)) {
		if (sandboxesBefore.has(name)) continue;
		const p = path.join(TMP_ROOT, name);
		try {
			fs.rmSync(p, {recursive: true, force: true});
		} catch {
			tryExec('chmod', ['-R', 'u+rwx', p]);
			fs.rmSync(p, {recursive: true, force: true});
		}
	}
}

// ------------------------------------------------------------------ write records

const environment = {
	runId,
	startedAt: startedAt.toISOString(),
	finishedAt: finishedAt.toISOString(),
	host: {
		platform: process.platform,
		arch: process.arch,
		osType: os.type(),
		osRelease: os.release(),
		macosVersion: process.platform === 'darwin' ? tryExec('sw_vers', ['-productVersion']) : null,
		cpuModel: os.cpus()[0]?.model ?? null,
		cpuCount: os.cpus().length,
		totalMemoryBytes: os.totalmem(),
		runningAsRoot: process.getuid?.() === 0,
	},
	toolchain: {
		node: process.version,
		nodeAbi: process.versions.modules,
		npm: tryExec('npm', ['--version']),
		systemFfprobe: tryExec('ffprobe', ['-version'])?.split('\n')[0] ?? null,
	},
	project: {
		name: JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).name,
		version: JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version,
		fixtureRemotion: JSON.parse(fs.readFileSync(path.join(REPO, 'tests', 'fixtures', 'basic', 'package.json'), 'utf8')).dependencies.remotion,
	},
	browser: browserFromEnv
		? {mode: 'configured', executable: redact(browserFromEnv)}
		: {
				mode: 'managed',
				sharedTestCache: fs.existsSync(sharedBrowser),
				version: (() => {
					try {
						return fs.readFileSync(path.join(sharedBrowser, 'node_modules', '.remotion', 'chrome-headless-shell', 'VERSION'), 'utf8').trim();
					} catch {
						return null;
					}
				})(),
			},
	testTmp: '<test-tmp> (outside the repository)',
	sandboxesKept: flags.has('keep-sandboxes'),
	vitestExitCode: exitCode,
};

const summaryRows = results.map((r) => {
	const f = featureById(r.featureId);
	const own = r.ownChecks ? `${r.ownChecks.status} (${r.ownChecks.passed}✓ ${r.ownChecks.failed}✗ ${r.ownChecks.skipped}↷)` : '—';
	return `| ${r.featureId} | ${f.name} | ${f.env} | ${own} | **${r.status}** | ${r.reasons.join('; ').replace(/\|/g, '\\|')} |`;
});
const details = results
	.filter((r) => r.checks?.length)
	.map((r) => {
		const lines = r.checks.map((c) => {
			const mark = {passed: '✓', failed: '✗', skipped: '↷'}[c.status] ?? '?';
			const fail = c.failure ? `\n\n  \`\`\`\n${c.failure.split('\n').slice(0, 15).map((l) => `  ${l}`).join('\n')}\n  \`\`\`` : '';
			return `- ${mark} ${c.title}${c.durationMs != null ? ` (${(c.durationMs / 1000).toFixed(1)} s)` : ''}${fail}`;
		});
		return `### ${r.featureId} ${r.name}\n\n${lines.join('\n')}`;
	})
	.join('\n\n');

const markdown = `# Verification run ${runId}

- Command: \`${displayCommand}\`${flags.has('skip-build') ? '' : ' (after `npm run build`)'}
- Host: ${environment.host.platform}-${environment.host.arch}, ${environment.host.osType} ${environment.host.osRelease}${environment.host.macosVersion ? ` (macOS ${environment.host.macosVersion})` : ''}
- Node ${environment.toolchain.node}, npm ${environment.toolchain.npm}; browser: ${environment.browser.mode}${environment.browser.version ? ` ${environment.browser.version}` : ''}
- Started ${environment.startedAt}, finished ${environment.finishedAt}; vitest exit code ${exitCode}

Status vocabulary: \`not_run / passed / failed / blocked\`. A feature is \`passed\` only when its own
checks passed in the acceptance environment it requires **and** all its dependencies passed.
Results from a non-Mac host are supplementary evidence for Mac-only features, never a pass.

| Feature | 名称 | 验收环境 | 本次自检 | 状态 | 原因 |
| --- | --- | --- | --- | --- | --- |
${summaryRows.join('\n')}

## Checks

${details || '_No automated checks executed._'}
`;

if (record) {
	fs.writeFileSync(path.join(runDir, 'vitest-output.log'), redact(consoleOutput.replace(/\x1b\[[0-9;]*m/g, '')));
	if (fs.existsSync(reportFile)) fs.writeFileSync(reportFile, redact(fs.readFileSync(reportFile, 'utf8')));
	fs.writeFileSync(path.join(runDir, 'feature-results.json'), JSON.stringify({runId, generatedAt: finishedAt.toISOString(), statusVocabulary: STATUSES, results}, null, 2) + '\n');
	fs.writeFileSync(path.join(runDir, 'environment.json'), JSON.stringify(environment, null, 2) + '\n');
	fs.writeFileSync(path.join(runDir, 'commands-and-results.md'), markdown);
	const artifacts = fs
		.readdirSync(runDir)
		.filter((n) => n !== 'artifacts.json')
		.sort()
		.map((n) => ({path: relRepo(path.join(runDir, n)), bytes: fs.statSync(path.join(runDir, n)).size, sha256: sha256(path.join(runDir, n))}));
	const testEvidence = runIds.map((id) => ({featureId: id, path: relRepo(testFiles.get(id)), sha256: sha256(testFiles.get(id))}));
	fs.writeFileSync(path.join(runDir, 'artifacts.json'), JSON.stringify({runId, records: artifacts, tests: testEvidence}, null, 2) + '\n');
	console.log(`\nVerification record: ${relRepo(runDir)}/`);
} else {
	fs.rmSync(scratch, {recursive: true, force: true});
}

console.log('\nFeature status:');
for (const r of results.filter((x) => selected.includes(x.featureId))) {
	console.log(`  ${r.featureId} ${r.status.padEnd(8)} ${r.reasons.join('; ')}`);
}
process.exit(results.some((r) => r.ownChecks?.status === 'failed') || exitCode !== 0 ? 1 : 0);
