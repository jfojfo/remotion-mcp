#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {pullArtifact, transferUrl, uploadProject} from './transfer.js';
import {SERVER_VERSION} from './version.js';
import type {Artifact} from './store.js';

const main = async () => {
	const [command, ...args] = process.argv.slice(2);
	if (!command || command === '--help') {
		console.log('remotion-mcp-client upload <directory> --name=<project-name>\nremotion-mcp-client pull <jobId> --output=<local-file> [--overwrite]\nremotion-mcp-client delete-project <upload:handle>\nEnvironment: REMOTION_MCP_URL. Upload needs no credentials; pull (MCP status query) and delete-project use REMOTION_MCP_TOKEN or REMOTION_MCP_TOKEN_FILE (default ~/.config/remotion-mcp/token)');
		return;
	}
	if (!['upload', 'pull', 'delete-project'].includes(command)) throw new Error(`Unknown command: ${command} (see --help)`);
	const flags = new Map(args.filter(a => a.startsWith('--')).map(a => { const [k, ...v] = a.slice(2).split('='); return [k, v.length ? v.join('=') : true] as const; }));
	const value = args.find(a => !a.startsWith('--'));
	if (!value) throw new Error('A project directory, job ID, or uploaded project handle is required');
	const url = process.env.REMOTION_MCP_URL;
	if (!url) throw new Error('Set REMOTION_MCP_URL to the MCP endpoint');
	if (command === 'upload') {
		const name = flags.get('name');
		if (typeof name !== 'string') throw new Error('Specify --name=<project-name>');
		console.log(JSON.stringify(await uploadProject({directory: value, name, url}), null, 2));
		return;
	}
	const tokenFile = process.env.REMOTION_MCP_TOKEN_FILE ?? path.join(os.homedir(), '.config/remotion-mcp/token');
	const token = process.env.REMOTION_MCP_TOKEN ?? fs.readFileSync(tokenFile.startsWith('~/') ? path.join(os.homedir(), tokenFile.slice(2)) : tokenFile, 'utf8').trim();
	let client: Client | undefined;
	const call = async (name: string, arguments_: Record<string, unknown>): Promise<Record<string, unknown>> => {
		if (!client) {
			client = new Client({name: 'remotion-mcp-transfer', version: SERVER_VERSION});
			await client.connect(new StreamableHTTPClientTransport(new URL(url), {requestInit: {headers: {Authorization: `Bearer ${token}`}}}));
		}
		const result = await client.callTool({name, arguments: arguments_}, undefined, {timeout: 10 * 60_000}) as CallToolResult;
		const data = result.structuredContent ?? JSON.parse(result.content.filter(c => c.type === 'text').map(c => c.text).join('\n'));
		if (result.isError) throw new Error(JSON.stringify(data));
		return data as Record<string, unknown>;
	};
	try {
		if (command === 'delete-project') {
			if (!value.startsWith('upload:')) throw new Error('Expected an uploaded project handle');
			const response = await fetch(transferUrl(url, '/projects/' + value.slice(7)), {method: 'DELETE', headers: {Authorization: `Bearer ${token}`}, redirect: 'error'});
			if (!response.ok) throw new Error(`Delete failed (${response.status}): ${await response.text()}`);
			console.log(JSON.stringify(await response.json(), null, 2)); return;
		}
		const output = flags.get('output');
		if (typeof output !== 'string') throw new Error('Specify --output=<local-file>');
		const job = await call('get_render_job', {jobId: value});
		if (job.status !== 'succeeded') throw new Error(`Job is ${job.status}; no completed artifact is available`);
		console.log(JSON.stringify(await pullArtifact({artifact: job.artifact as Artifact, destination: output, url, overwrite: flags.has('overwrite')}), null, 2));
	} finally { await client?.close(); }
};
main().catch(err => { console.error((err as Error).message); process.exitCode = 1; });
