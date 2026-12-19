#!/usr/bin/env node
/**
 * Packages the service into a self-contained install directory, separate from the source:
 *
 *   npm run package -- --out=~/work/tools/remotion-mcp
 *
 *   <out>/remotion-mcp          launcher (run this; launchd points here)
 *   <out>/remotion-mcp-client   upload/download client (preserves caller cwd)
 *   <out>/app/                  dist/, helpers/, guide/, package.json, production node_modules
 *   <out>/config.example.json   reference configuration
 *   <out>/config.json           yours: created by you, never touched by this script
 *   <out>/token                 yours: Bearer token (chmod 600), never touched
 *   <out>/.remotion-mcp/        runtime data created by the service, never touched
 *   <out>/artifacts/           verified downloadable files, never touched
 *
 * Re-running upgrades in place: only app/, the launcher and config.example.json are
 * replaced. Restart the service afterwards. The service needs Node >= 22 on PATH (or
 * REMOTION_MCP_NODE); it runs npm, the project-local Remotion CLI and helpers with it.
 *
 * Flags: --out=<dir> (default release/remotion-mcp)  --skip-build
 */
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LAUNCHER_MARKER = '# remotion-mcp launcher';

const flags = new Map(
	process.argv
		.slice(2)
		.filter((a) => a.startsWith('--'))
		.map((a) => {
			const [k, ...v] = a.slice(2).split('=');
			return [k, v.length ? v.join('=') : true];
		}),
);
const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);
const out = path.resolve(expandHome(typeof flags.get('out') === 'string' ? flags.get('out') : path.join(REPO, 'release', 'remotion-mcp')));

const LAUNCHER = `#!/bin/sh
${LAUNCHER_MARKER}: config.json, token and runtime data live next to this file.
set -e
self=$0
while [ -L "$self" ]; do
	link=$(readlink "$self")
	case $link in
	/*) self=$link ;;
	*) self=$(dirname "$self")/$link ;;
	esac
done
home=$(cd "$(dirname "$self")" && pwd -P)
node=\${REMOTION_MCP_NODE:-$(command -v node || true)}
if [ -z "$node" ]; then
	echo "remotion-mcp: node not found; put Node >= 22 on PATH or set REMOTION_MCP_NODE" >&2
	exit 127
fi
cd "$home"
export REMOTION_MCP_HOME="$home"
exec "$node" "$home/app/dist/index.js" "$@"
`;

const run = (cmd, args, opts = {}) => execFileSync(cmd, args, {stdio: 'inherit', ...opts});

const launcherPath = path.join(out, 'remotion-mcp');
if (fs.existsSync(launcherPath) && !fs.readFileSync(launcherPath, 'utf8').includes(LAUNCHER_MARKER)) {
	console.error(`${launcherPath} exists and is not a remotion-mcp launcher; choose another --out`);
	process.exit(2);
}
if (out === REPO || REPO.startsWith(out + path.sep)) {
	console.error('--out must be a separate directory, not the source checkout or one of its parents');
	process.exit(2);
}

if (!flags.has('skip-build')) run('npm', ['run', 'build'], {cwd: REPO});

fs.mkdirSync(out, {recursive: true, mode: 0o700});
const staging = path.join(out, '.app-new');
const previous = path.join(out, '.app-old');
fs.rmSync(staging, {recursive: true, force: true});
fs.rmSync(previous, {recursive: true, force: true});
fs.mkdirSync(staging);
for (const entry of ['dist', 'helpers', 'guide', 'package.json', 'package-lock.json']) {
	fs.cpSync(path.join(REPO, entry), path.join(staging, entry), {recursive: true});
}
run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {cwd: staging});

const app = path.join(out, 'app');
if (fs.existsSync(app)) fs.renameSync(app, previous);
fs.renameSync(staging, app);
fs.rmSync(previous, {recursive: true, force: true});

fs.writeFileSync(launcherPath, LAUNCHER, {mode: 0o755});
fs.chmodSync(launcherPath, 0o755);
const clientLauncher = path.join(out, 'remotion-mcp-client');
fs.writeFileSync(clientLauncher, LAUNCHER.replace('cd "$home"\nexport REMOTION_MCP_HOME="$home"\n', '').replace('/dist/index.js', '/dist/client.js'), {mode: 0o755});
fs.chmodSync(clientLauncher, 0o755);
const example = JSON.parse(fs.readFileSync(path.join(REPO, 'docs', 'config.example.json'), 'utf8'));
delete example.tokenFile;
example.comment =
	'Copy to config.json in this directory (chmod 600). The token goes into ./token (chmod 600); set tokenFile only to read it from elsewhere.';
fs.writeFileSync(path.join(out, 'config.example.json'), JSON.stringify(example, null, 2) + '\n');

const {version} = JSON.parse(fs.readFileSync(path.join(app, 'package.json'), 'utf8'));
const missing = ['config.json', 'token'].filter((f) => !fs.existsSync(path.join(out, f)));
console.log(`\nremotion-mcp ${version} installed in ${out}`);
if (missing.length > 0) console.log(`Still needed before the first start: ${missing.join(', ')} (see docs/guide.md §4).`);
console.log(`Start: ${launcherPath}   (restart the service if it is already running)`);
