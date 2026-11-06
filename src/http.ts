import crypto from 'node:crypto';
import http from 'node:http';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type {ResolvedConfig} from './config.js';
import type {Service} from './service.js';
import {buildMcpServer} from './tools.js';

const MAX_BODY_BYTES = 4 * 1024 * 1024;

const digest = (s: string) => crypto.createHash('sha256').update(s).digest();

export const tokenMatches = (header: string | undefined, token: string) => {
	if (!header) return false;
	const m = /^Bearer\s+(.+)$/i.exec(header.trim());
	if (!m) return false;
	return crypto.timingSafeEqual(digest(m[1]), digest(token));
};

const sendJson = (res: http.ServerResponse, status: number, body: object, headers: Record<string, string> = {}) => {
	if (res.headersSent) return;
	res.writeHead(status, {'content-type': 'application/json', ...headers});
	res.end(JSON.stringify(body));
};

const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
	new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on('data', (c: Buffer) => {
			size += c.length;
			if (size > MAX_BODY_BYTES) {
				reject(Object.assign(new Error('body too large'), {status: 413}));
				req.destroy();
				return;
			}
			chunks.push(c);
		});
		req.on('end', () => resolve(Buffer.concat(chunks)));
		req.on('error', reject);
	});

const KEEP_ALIVE_MS = 65_000;

export type AccessLog = (entry: {method: string; path: string; status: number; ms: number; reason?: string}) => void;

/**
 * `/mcp`: Streamable HTTP (stateless, JSON responses). Every request needs the Bearer
 * token; browser requests additionally need an allowed Origin. Background jobs are
 * independent of the HTTP/MCP session, so disconnects never cancel them.
 */
export const createHttpServer = (service: Service, config: ResolvedConfig, accessLog: AccessLog = () => undefined) => {
	const httpServer = http.createServer(async (req, res) => {
		const started = Date.now();
		const url = new URL(req.url ?? '/', 'http://localhost');
		const done = (status: number, reason?: string) =>
			accessLog({method: req.method ?? '?', path: url.pathname, status, ms: Date.now() - started, reason});

		if (url.pathname === '/healthz') {
			sendJson(res, 200, {ok: true});
			return done(200);
		}
		if (url.pathname !== '/mcp') {
			sendJson(res, 404, {error: 'not_found'});
			return done(404);
		}
		const origin = req.headers.origin;
		if (origin !== undefined && !config.allowedOrigins.includes(origin)) {
			sendJson(res, 403, {error: 'origin_not_allowed'});
			return done(403, 'origin');
		}
		if (!tokenMatches(req.headers.authorization, config.token)) {
			sendJson(res, 401, {error: 'unauthorized'}, {'www-authenticate': 'Bearer realm="remotion-mcp"'});
			return done(401, req.headers.authorization ? 'bad token' : 'no token');
		}
		if (req.method !== 'POST') {
			sendJson(res, 405, {jsonrpc: '2.0', error: {code: -32000, message: 'Method not allowed (stateless server: use POST)'}, id: null}, {allow: 'POST'});
			return done(405);
		}
		let body: unknown;
		try {
			const raw = await readBody(req);
			body = JSON.parse(raw.toString('utf8'));
		} catch (err) {
			const status = (err as {status?: number}).status ?? 400;
			sendJson(res, status, {jsonrpc: '2.0', error: {code: -32700, message: status === 413 ? 'Request too large' : 'Parse error'}, id: null});
			return done(status);
		}
		const server = buildMcpServer(service);
		const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
		res.on('close', () => {
			void transport.close();
			void server.close();
		});
		try {
			await server.connect(transport);
			await transport.handleRequest(req, res, body);
			done(res.statusCode);
		} catch (err) {
			sendJson(res, 500, {jsonrpc: '2.0', error: {code: -32603, message: service.redact((err as Error).message)}, id: null});
			done(500);
		}
	});
	// Agents poll get_render_job with pauses; Node's 5 s default makes clients race a
	// server-side close when they reuse a pooled connection ("other side closed").
	httpServer.keepAliveTimeout = KEEP_ALIVE_MS;
	httpServer.headersTimeout = KEEP_ALIVE_MS + 1000;
	return httpServer;
};
