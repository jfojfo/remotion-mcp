import crypto from 'node:crypto';
import http from 'node:http';
import {pipeline} from 'node:stream/promises';
import {ToolError} from './errors.js';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type {ResolvedConfig} from './config.js';
import type {Service} from './service.js';
import {buildMcpServer, TOOL_NAMES} from './tools.js';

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

export type AccessLog = (entry: {requestId: string; method: string; path: string; status: number; ms: number; reason?: string; tool?: string; logCursor?: number | 'invalid'; requestBytes: number; responseWireBytes: number}) => void;

/**
 * `/mcp`: Streamable HTTP (stateless, JSON responses). MCP and project deletion need the Bearer
 * token. Project POST and artifact GET/HEAD are public; project routes retain browser Origin checks. Background jobs are
 * independent of the HTTP/MCP session, so disconnects never cancel them.
 */
export const createHttpServer = (service: Service, config: ResolvedConfig, accessLog: AccessLog = () => undefined) => {
	const httpServer = http.createServer(async (req, res) => {
		const started = Date.now();
		const requestId = crypto.randomUUID();
		res.setHeader('x-request-id', requestId);
		const socket = req.socket;
		const bytesBefore = socket.bytesWritten;
		let requestBytes = 0;
		let tool: string | undefined;
		let logCursor: number | 'invalid' | undefined;
		let logged = false;
		const url = new URL(req.url ?? '/', 'http://localhost');
		const done = (status: number, reason?: string) => {
			if (logged) return;
			if (!res.writableFinished && !res.destroyed) { res.once('finish', () => done(status, reason)); return; }
			logged = true;
			accessLog({requestId, method: req.method ?? '?', path: url.pathname, status, ms: Date.now() - started, reason, tool, logCursor, requestBytes, responseWireBytes: Math.max(0, socket.bytesWritten - bytesBefore)});
		};
		res.once('close', () => { if (!res.writableFinished) done(499, 'connection_closed'); });

		if (url.pathname === '/healthz') {
			sendJson(res, 200, {ok: true});
			return done(200);
		}
		if (url.pathname !== '/mcp' && url.pathname !== '/projects' && !url.pathname.startsWith('/projects/') && !url.pathname.startsWith('/artifacts/')) {
			sendJson(res, 404, {error: 'not_found'});
			return done(404);
		}
		const publicDownload = url.pathname.startsWith('/artifacts/') && (req.method === 'GET' || req.method === 'HEAD');
		const publicUpload = url.pathname === '/projects' && req.method === 'POST';
		const origin = req.headers.origin;
		if (!publicDownload && origin !== undefined && !config.allowedOrigins.includes(origin)) {
			sendJson(res, 403, {error: 'origin_not_allowed'});
			return done(403, 'origin');
		}
		if (!publicDownload && !publicUpload && !tokenMatches(req.headers.authorization, config.token)) {
			sendJson(res, 401, {error: 'unauthorized'}, {'www-authenticate': 'Bearer realm="remotion-mcp"'});
			return done(401, req.headers.authorization ? 'bad token' : 'no token');
		}
		if (url.pathname !== '/mcp') {
			try {
				if (url.pathname === '/projects' && req.method === 'POST') {
					if (req.headers['content-type']?.split(';')[0] !== 'application/gzip') { sendJson(res, 415, {error: 'Expected application/gzip'}); return done(415); }
					if (Number(req.headers['content-length'] ?? 0) > config.snapshot.maxBytes) { sendJson(res, 413, {error: 'UPLOAD_TOO_LARGE'}); return done(413); }
					const project = await service.uploads.receive(req, url.searchParams.get('name') ?? '');
					sendJson(res, 201, project);
					return done(201);
				}
				if (url.pathname.startsWith('/projects/') && req.method === 'DELETE') {
					const project = 'upload:' + decodeURIComponent(url.pathname.slice('/projects/'.length));
					sendJson(res, 200, await service.deleteUpload(project));
					return done(200);
				}
				if (url.pathname.startsWith('/artifacts/') && (req.method === 'GET' || req.method === 'HEAD')) {
					const jobStatus = service.pendingArtifactStatus(url.pathname);
					if (jobStatus) {
						sendJson(res, 409, {error: 'ARTIFACT_NOT_READY', jobStatus}, {'cache-control': 'no-store', 'retry-after': '2'});
						return done(409, 'ARTIFACT_NOT_READY');
					}
					const lease = await service.artifacts.open(url.pathname);
					try {
						const {artifact, handle} = lease;
						const etag = `"${artifact.sha256}"`;
						let start = 0, end = artifact.bytes - 1, status = 200;
						const range = req.method === 'GET' && (!req.headers['if-range'] || req.headers['if-range'] === etag) ? req.headers.range : undefined;
						if (range) {
							const m = /^bytes=(\d*)-(\d*)$/.exec(range);
							if (!m || (!m[1] && !m[2])) { sendJson(res, 416, {error: 'INVALID_RANGE'}, {'content-range': `bytes */${artifact.bytes}`}); return done(416); }
							if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), end); }
							else start = Math.max(0, artifact.bytes - Number(m[2]));
							if (![start, end, Number(m[2] || 0)].every(Number.isSafeInteger) || start < 0 || start > end || start >= artifact.bytes || (!m[1] && Number(m[2]) === 0)) { sendJson(res, 416, {error: 'INVALID_RANGE'}, {'content-range': `bytes */${artifact.bytes}`}); return done(416); }
							status = 206;
						}
						res.writeHead(status, {'content-type': artifact.mimeType!, 'content-length': end - start + 1, 'accept-ranges': 'bytes', etag, 'cache-control': 'private, no-store', 'content-disposition': `attachment; filename="artifact${artifact.output.slice(artifact.output.lastIndexOf('.'))}"; filename*=UTF-8''${encodeURIComponent(artifact.filename!)}`, ...(status === 206 ? {'content-range': `bytes ${start}-${end}/${artifact.bytes}`} : {})});
						if (req.method === 'HEAD') res.end();
						else await pipeline(handle.createReadStream({start, end, autoClose: false}), res);
						done(status);
					} finally { try { await lease.handle.close(); } finally { lease.release(); } }
					return;
				}
				sendJson(res, 405, {error: 'method_not_allowed'});
				return done(405);
			} catch (err) {
				const code = err instanceof ToolError ? err.code : 'TRANSFER_FAILED';
				const status = code === 'ARTIFACT_NOT_FOUND' || code === 'PROJECT_NOT_FOUND' ? 404 : code === 'ARTIFACT_EXPIRED' ? 410 : code === 'DOWNLOAD_BUSY' || code === 'UPLOAD_BUSY' || code === 'PROJECT_BUSY' ? 409 : code === 'UPLOAD_TOO_LARGE' ? 413 : code === 'PROJECT_CAPACITY' || code === 'ARTIFACT_CAPACITY' ? 507 : code === 'ARTIFACT_UNAVAILABLE' ? 503 : 400;
				if (!res.headersSent && !res.destroyed) {
					// details names the offending path/dependency; same redaction as MCP error payloads.
					let details: Record<string, unknown> | undefined;
					if (err instanceof ToolError && Object.keys(err.details).length) {
						try { details = JSON.parse(service.redact(JSON.stringify(err.details))); } catch { details = undefined; }
					}
					sendJson(res, status, {error: code, message: service.redact((err as Error).message), ...(details ? {details} : {})});
				}
				else if (!res.writableFinished) res.destroy();
				return done(status, code);
			}
		}
		if (req.method !== 'POST') {
			sendJson(res, 405, {jsonrpc: '2.0', error: {code: -32000, message: 'Method not allowed (stateless server: use POST)'}, id: null}, {allow: 'POST'});
			return done(405);
		}
		let body: unknown;
		try {
			const raw = await readBody(req);
			requestBytes = raw.length;
			body = JSON.parse(raw.toString('utf8'));
			if (body && typeof body === 'object' && 'params' in body) {
				const params = (body as {params?: {name?: unknown; arguments?: {logCursor?: unknown}}}).params;
				if (params && typeof params === 'object' && TOOL_NAMES.includes(params.name as typeof TOOL_NAMES[number])) tool = String(params.name);
				const cursor = params?.arguments?.logCursor;
				if (cursor !== undefined) logCursor = typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 'invalid';
			}
		} catch (err) {
			const status = (err as {status?: number}).status ?? 400;
			sendJson(res, status, {jsonrpc: '2.0', error: {code: -32700, message: status === 413 ? 'Request too large' : 'Parse error'}, id: null});
			return done(status);
		}
		const requestAbort = new AbortController();
		const server = buildMcpServer(service, requestAbort.signal);
		const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined, enableJsonResponse: true});
		res.on('close', () => {
			requestAbort.abort();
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
