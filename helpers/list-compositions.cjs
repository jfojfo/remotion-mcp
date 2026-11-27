'use strict';
// Runs inside a prepared server workspace (cwd) with the configured Node binary.
// Uses the project-local @remotion/renderer that ships with the project's @remotion/cli,
// because the CLI `compositions` command only prints a human-readable table.
// Input: JSON on stdin {serveUrl, inputProps, browserExecutable, gl, timeoutInMilliseconds}.
// Output: one line "__REMOTION_MCP_RESULT__ <json>" on stdout.
const {createRequire} = require('node:module');
const path = require('node:path');

const readStdin = () =>
	new Promise((resolve, reject) => {
		let data = '';
		process.stdin.setEncoding('utf8');
		process.stdin.on('data', (c) => (data += c));
		process.stdin.on('end', () => resolve(data));
		process.stdin.on('error', reject);
	});

const main = async () => {
	const params = JSON.parse(await readStdin());
	const projectRequire = createRequire(path.join(process.cwd(), 'package.json'));
	const cliPkg = projectRequire.resolve('@remotion/cli/package.json');
	const renderer = createRequire(cliPkg)('@remotion/renderer');
	const comps = await renderer.getCompositions(params.serveUrl, {
		inputProps: params.inputProps,
		browserExecutable: params.browserExecutable,
		chromiumOptions: {gl: params.gl ?? null},
		timeoutInMilliseconds: params.timeoutInMilliseconds,
		logLevel: 'info',
	});
	const result = comps.map((c) => ({
		id: c.id,
		width: c.width,
		height: c.height,
		fps: c.fps,
		durationInFrames: c.durationInFrames,
		durationInSeconds: c.durationInFrames / c.fps,
	}));
	process.stdout.write('\n__REMOTION_MCP_RESULT__ ' + JSON.stringify(result) + '\n');
};

main().then(
	() => process.exit(0),
	(err) => {
		console.error(err && err.stack ? err.stack : String(err));
		process.exit(1);
	},
);
