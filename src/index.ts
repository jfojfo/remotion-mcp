#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {ConfigError, ensureStorageLayout, loadConfig} from './config.js';
import {createHttpServer} from './http.js';
import {Service} from './service.js';
import {SERVER_NAME, SERVER_VERSION} from './version.js';

const HELP = `${SERVER_NAME} ${SERVER_VERSION}

Usage: remotion-mcp

Installed release (scripts/package.mjs): everything lives in the install directory
that holds the remotion-mcp launcher:
  config.json            configuration (chmod 600)
  token                  Bearer token, used when config.json sets no tokenFile (chmod 600)
  .remotion-mcp/         workspaces, server node_modules, browsers, job state, logs
  app/                   service code, replaced on upgrade
  artifacts/             private, immutable deliverables served over HTTP
  remotion-mcp-client    project upload and artifact download command

From a source checkout (node dist/index.js) the base is the current working directory
and config.json lives in ./.remotion-mcp/data/.

Environment:
  REMOTION_MCP_HOME         install directory (set by the launcher)
  REMOTION_MCP_TOKEN        Bearer token (>= 16 chars), or
  REMOTION_MCP_TOKEN_FILE   file containing the token (chmod 600)
  REMOTION_MCP_HOST         listen address (default 127.0.0.1)
  REMOTION_MCP_PORT         listen port (default 9005)
`;

const log = (msg: string) => process.stderr.write(`${new Date().toISOString()} ${msg}\n`);

const main = async () => {
	if (process.argv.includes('--help') || process.argv.includes('-h')) {
		process.stdout.write(HELP);
		return;
	}
	if (process.argv.includes('--version')) {
		process.stdout.write(`${SERVER_VERSION}\n`);
		return;
	}
	// Fixed once: child processes get explicit cwd values and never move this.
	const installHome = process.env.REMOTION_MCP_HOME;
	const baseDir = fs.realpathSync(installHome ? path.resolve(installHome) : process.cwd());
	const layout = installHome ? {configFile: 'config.json', defaultTokenFile: 'token'} : {};
	let config;
	try {
		config = loadConfig({baseDir, ...layout});
	} catch (err) {
		if (err instanceof ConfigError) {
			log(err.message);
			process.exitCode = 2;
			return;
		}
		throw err;
	}
	ensureStorageLayout(config.storage);
	const service = new Service(config);
	await service.start();
	for (const warning of service.storageWarnings()) log(`warning: ${warning}`);

	const httpServer = createHttpServer(service, config, (e) => {
		if (e.status >= 400 || process.env.REMOTION_MCP_ACCESS_LOG === '1') {
			log(`http ${JSON.stringify(e)}`);
		}
	});
	await new Promise<void>((resolve, reject) => {
		httpServer.once('error', reject);
		httpServer.listen(config.port, config.host, () => resolve());
	});
	const address = httpServer.address();
	const port = typeof address === 'object' && address ? address.port : config.port;
	fs.writeFileSync(path.join(config.storage.dataDir, 'endpoint.json'), JSON.stringify({host: config.host, port}) + '\n');
	log(`${SERVER_NAME} ${SERVER_VERSION} listening on http://${config.host}:${port}/mcp (data: .remotion-mcp/)`);

	let stopping = false;
	const shutdown = async (signal: string) => {
		if (stopping) return;
		stopping = true;
		log(`${signal} received, stopping`);
		httpServer.close();
		httpServer.closeAllConnections?.();
		await service.stop();
		process.exit(0);
	};
	process.on('SIGINT', () => void shutdown('SIGINT'));
	process.on('SIGTERM', () => void shutdown('SIGTERM'));
};

main().catch((err) => {
	log(`fatal: ${(err as Error).message}`);
	process.exit(1);
});
