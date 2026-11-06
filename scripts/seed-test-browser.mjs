#!/usr/bin/env node
/**
 * Builds the shared managed-browser cache used by the feature tests
 * (`<test-tmp>/browser-cache/<platform>-<arch>/`, copied into every sandbox), so test
 * runs do not download Chrome Headless Shell once per sandbox.
 *
 *   node scripts/seed-test-browser.mjs                 # `remotion browser ensure` (same as the service)
 *   node scripts/seed-test-browser.mjs --zip file.zip  # unpack an already downloaded archive
 *
 * The layout matches what the service creates in `.remotion-mcp/cache/browsers/`.
 * `<test-tmp>` is $REMOTION_MCP_TEST_TMP or <os tmpdir>/remotion-mcp-tests.
 */
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = process.env.REMOTION_MCP_TEST_TMP ?? path.join(os.tmpdir(), 'remotion-mcp-tests');
const dest = path.join(TMP_ROOT, 'browser-cache', `${process.platform}-${process.arch}`);
const shellRoot = path.join(dest, 'node_modules', '.remotion', 'chrome-headless-shell');
const NAMES = ['headless_shell', 'chrome-headless-shell', 'chrome-headless-shell.exe'];

const findExecutable = (root) => {
	if (!fs.existsSync(root)) return null;
	for (const rel of fs.readdirSync(root, {recursive: true}).map(String)) {
		if (NAMES.includes(path.basename(rel))) {
			const abs = path.join(root, rel);
			if (fs.statSync(abs).isFile()) return abs;
		}
	}
	return null;
};

const args = process.argv.slice(2);
const zipIndex = args.indexOf('--zip');
const force = args.includes('--force');

const existing = findExecutable(shellRoot);
if (existing && !force) {
	console.log(`Already seeded: ${existing}`);
	process.exit(0);
}
fs.rmSync(dest, {recursive: true, force: true});
fs.mkdirSync(dest, {recursive: true});
fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({name: 'remotion-mcp-browser-cache', private: true}));

if (zipIndex !== -1) {
	const zip = path.resolve(args[zipIndex + 1] ?? '');
	if (!fs.existsSync(zip)) {
		console.error(`--zip needs an existing archive, got ${zip}`);
		process.exit(2);
	}
	const target = path.join(shellRoot, `${process.platform}-${process.arch}`);
	fs.mkdirSync(target, {recursive: true});
	if (process.platform === 'darwin') execFileSync('ditto', ['-x', '-k', zip, target], {stdio: 'inherit'});
	else execFileSync('unzip', ['-q', '-o', zip, '-d', target], {stdio: 'inherit'});
	const version = /(\d+\.\d+\.\d+\.\d+)/.exec(path.basename(zip))?.[1];
	if (version) fs.writeFileSync(path.join(shellRoot, 'VERSION'), `${version}\n`);
} else {
	// A throwaway install of the basic fixture provides the project-local Remotion CLI.
	const work = fs.mkdtempSync(path.join(os.tmpdir(), 'remotion-mcp-seed-'));
	try {
		fs.cpSync(path.join(REPO, 'tests', 'fixtures', 'basic'), work, {
			recursive: true,
			filter: (src) => !['node_modules', 'out'].includes(path.basename(src)),
		});
		console.log('> npm ci (basic fixture, for the project-local Remotion CLI)');
		execFileSync('npm', ['ci', '--no-audit', '--no-fund'], {cwd: work, stdio: 'inherit'});
		console.log('> remotion browser ensure');
		execFileSync(process.execPath, [path.join(work, 'node_modules', '@remotion', 'cli', 'remotion-cli.js'), 'browser', 'ensure'], {
			cwd: dest,
			stdio: 'inherit',
		});
	} finally {
		fs.rmSync(work, {recursive: true, force: true});
	}
}

const exe = findExecutable(shellRoot);
if (!exe) {
	console.error('No Chrome Headless Shell executable found after seeding.');
	process.exit(1);
}
fs.chmodSync(exe, 0o755);
console.log(`Seeded managed browser: ${exe}`);
