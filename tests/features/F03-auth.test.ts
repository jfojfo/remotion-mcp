import fs from 'node:fs';
import path from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {call, connect, copyFixture, makeSandbox, startServer, writeServiceConfig, TEST_TOKEN, type RunningServer, type Sandbox} from '../helpers/harness.js';

const rpc = (method: string, params: object = {}, id = 1) =>
	JSON.stringify({jsonrpc: '2.0', id, method, params});

const listFiles = (dir: string): string[] => {
	if (!fs.existsSync(dir)) return [];
	return fs.readdirSync(dir, {recursive: true}).map(String).sort();
};

describe('F03 call authentication', () => {
	let sb: Sandbox;
	let server: RunningServer;

	beforeAll(async () => {
		sb = makeSandbox('f03');
		copyFixture('basic', sb.projectAbs('demo'));
		writeServiceConfig(sb, {allowedOrigins: ['https://trusted.example']});
		server = await startServer(sb);
	});
	afterAll(async () => {
		await server?.stop();
	});

	const post = (headers: Record<string, string>, body = rpc('tools/call', {name: 'prepare_project', arguments: {project: '~/work/project/demo', entry: 'src/index.ts'}})) =>
		fetch(server.url, {
			method: 'POST',
			headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers},
			body,
		});

	it('F03: missing or wrong token → HTTP 401, no job, no workspace', async () => {
		const runtime = path.join(sb.serviceDir, '.remotion-mcp');
		const jobsBefore = listFiles(path.join(runtime, 'data', 'state', 'jobs'));
		const cacheBefore = listFiles(path.join(runtime, 'cache', 'projects'));

		const noToken = await post({});
		expect(noToken.status).toBe(401);
		expect(noToken.headers.get('www-authenticate')).toMatch(/^Bearer/);
		const wrong = await post({authorization: 'Bearer wrong-token-wrong-token'});
		expect(wrong.status).toBe(401);
		const basic = await post({authorization: `Basic ${Buffer.from(`x:${TEST_TOKEN}`).toString('base64')}`});
		expect(basic.status).toBe(401);
		const body = await wrong.text();
		expect(body).not.toContain(TEST_TOKEN);

		await new Promise((r) => setTimeout(r, 500));
		expect(listFiles(path.join(runtime, 'data', 'state', 'jobs'))).toEqual(jobsBefore);
		expect(listFiles(path.join(runtime, 'cache', 'projects'))).toEqual(cacheBefore);
		expect(fs.readdirSync(path.join(runtime, 'data', 'state', 'projects'))).toEqual([]);
	});

	it('F03: an SDK client with a wrong token cannot connect', async () => {
		await expect(connect(server.url, 'definitely-not-the-token')).rejects.toThrow();
	});

	it('F03: a valid token can call tools', async () => {
		const client = await connect(server.url);
		const res = await call(client, 'get_server_info');
		expect(res.isError).toBe(false);
		await client.close();
	});

	it('F03: disallowed Origin is rejected even with a valid token; allowed Origin works', async () => {
		const evil = await post({authorization: `Bearer ${TEST_TOKEN}`, origin: 'https://evil.example'}, rpc('tools/list'));
		expect(evil.status).toBe(403);
		const init = rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'curl', version: '1'}});
		const trusted = await post({authorization: `Bearer ${TEST_TOKEN}`, origin: 'https://trusted.example'}, init);
		expect(trusted.status).toBe(200);
	});

	it('F03: token never appears in responses, server output or logs', async () => {
		const client = await connect(server.url);
		const info = await call(client, 'get_server_info');
		expect(info.text).not.toContain(TEST_TOKEN);
		await client.close();
		expect(server.output()).not.toContain(TEST_TOKEN);
		const dataDir = path.join(sb.serviceDir, '.remotion-mcp', 'data');
		for (const rel of listFiles(dataDir)) {
			const p = path.join(dataDir, rel);
			if (fs.statSync(p).isFile()) expect(fs.readFileSync(p, 'utf8'), rel).not.toContain(TEST_TOKEN);
		}
	});
});
