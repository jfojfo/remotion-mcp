import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {call, connect, makeSandbox, startServer, writeServiceConfig, type RunningServer} from '../helpers/harness.js';

describe('F05 runtime environment report', () => {
	let server: RunningServer | null = null;
	afterEach(async () => {
		await server?.stop();
		server = null;
	});

	it('F05: reports the real OS, CPU architecture, Node and npm of this machine', async () => {
		const sb = makeSandbox('f05-real');
		server = await startServer(sb);
		const client = await connect(server.url);
		const {data, isError, text} = await call(client, 'get_server_info');
		expect(isError).toBe(false);
		expect(data.platform.os).toBe(process.platform);
		expect(data.platform.arch).toBe(process.arch);
		expect(data.platform.release).toBe(os.release());
		expect(data.toolchain.node.status).toBe('available');
		expect(data.toolchain.node.version).toBe(process.version);
		expect(data.toolchain.node.abi).toBe(process.versions.modules);
		const npmVersion = execFileSync('npm', ['--version'], {encoding: 'utf8'}).trim();
		expect(data.toolchain.npm).toMatchObject({status: 'available', version: npmVersion});
		expect(data.toolchain.projectRenderCli.source).toBe('project-local');
		expect(data.toolchain.globalRemotionCli.usedForRendering).toBe(false);
		expect(data.storage.cache).toMatchObject({location: '.remotion-mcp/cache/', writable: true});
		expect(data.storage.data).toMatchObject({location: '.remotion-mcp/data/', writable: true});
		expect(typeof data.storage.freeBytes).toBe('number');
		// No Mac/host absolute paths leak.
		expect(text).not.toContain(sb.serviceDir);
		expect(text).not.toContain(sb.home);
		await client.close();
	});

	it('F05: invalid Node/npm are reported as missing instead of available', async () => {
		const sb = makeSandbox('f05-missing');
		writeServiceConfig(sb, {node: '/nonexistent/bin/node', npm: '/nonexistent/bin/npm'});
		server = await startServer(sb);
		const client = await connect(server.url);
		const {data} = await call(client, 'get_server_info');
		expect(data.toolchain.node.status).toBe('missing');
		expect(data.toolchain.node.version).toBeUndefined();
		expect(['missing', 'failed']).toContain(data.toolchain.npm.status);
		await client.close();
	});

	it('F05: read-only cache/data directories are reported as not writable', async () => {
		const sb = makeSandbox('f05-readonly');
		server = await startServer(sb);
		const client = await connect(server.url);
		const cacheDir = path.join(sb.serviceDir, '.remotion-mcp', 'cache');
		fs.chmodSync(cacheDir, 0o555);
		try {
			const {data} = await call(client, 'get_server_info');
			expect(data.storage.cache.writable).toBe(false);
			expect(data.storage.cache.error).toBe('EACCES');
			expect(data.storage.data.writable).toBe(true);
		} finally {
			fs.chmodSync(cacheDir, 0o755);
			await client.close();
		}
	});

	it('F05: a status query never downloads a browser', async () => {
		const sb = makeSandbox('f05-nodownload');
		server = await startServer(sb);
		const client = await connect(server.url);
		const {data} = await call(client, 'get_server_info');
		expect(data.browser).toMatchObject({mode: 'managed', present: false, status: 'missing'});
		const browsersDir = path.join(sb.serviceDir, '.remotion-mcp', 'cache', 'browsers');
		expect(fs.readdirSync(browsersDir)).toEqual([]);
		await client.close();
	});
});
