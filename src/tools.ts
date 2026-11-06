import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {toErrorPayload} from './errors.js';
import type {Service} from './service.js';
import {SERVER_NAME, SERVER_VERSION} from './version.js';

export const TOOL_NAMES = [
	'get_server_info',
	'prepare_project',
	'list_compositions',
	'render_still',
	'submit_render',
	'get_render_job',
	'cancel_render_job',
	'cleanup_project',
] as const;

const project = z
	.string()
	.min(3)
	.describe('Home-relative shared project path, e.g. "~/work/project/demo". Resolved against the Mac account\'s Home.');
const entry = z.string().min(1).describe('Entry file relative to the project root, e.g. "src/index.ts".');
const inputProps = z
	.record(z.string(), z.unknown())
	.optional()
	.describe('JSON-serializable input props passed to the composition.');
const compositionId = z.string().min(1).describe('Composition ID as returned by list_compositions.');
const jobId = z.string().min(1).describe('Job ID returned by prepare_project, render_still or submit_render.');

const errorShape = z.object({code: z.string(), message: z.string(), details: z.record(z.string(), z.unknown())});
const progressShape = z
	.object({
		phase: z.enum(['snapshot', 'install', 'bundle', 'render', 'verify', 'publish']),
		step: z.string().optional(),
		current: z.number().optional(),
		total: z.number().optional(),
		ratio: z.number().optional(),
	})
	.nullable();
const jobStatus = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted']);
const submitOutput = {
	jobId: z.string(),
	status: jobStatus,
	type: z.enum(['prepare', 'still', 'render']),
	project: z.string(),
	createdAt: z.string(),
};

const ok = (data: object): CallToolResult => ({
	content: [{type: 'text', text: JSON.stringify(data, null, 2)}],
	structuredContent: data as Record<string, unknown>,
});

const fail = (err: unknown, redact: (s: string) => string): CallToolResult => {
	const payload = toErrorPayload(err);
	let safe = payload;
	try {
		safe = JSON.parse(redact(JSON.stringify(payload)));
	} catch {
		// keep payload
	}
	return {
		isError: true,
		content: [{type: 'text', text: JSON.stringify({error: safe}, null, 2)}],
		// The declared output schema describes success. SDK clients validate any
		// structuredContent after tools/list, even on isError responses.
	};
};

/** A fresh MCP server per HTTP request (stateless transport); jobs live in `service`. */
export const buildMcpServer = (service: Service): McpServer => {
	const server = new McpServer(
		{name: SERVER_NAME, version: SERVER_VERSION},
		{
			instructions:
				'Remote Remotion renderer on a Mac. Workflow: prepare_project → get_render_job until succeeded → list_compositions → render_still / submit_render → poll get_render_job → read the artifact at the returned Home-relative path → cleanup_project when done. Projects must contain package.json and package-lock.json; outputs go to out/ and are never overwritten.',
		},
	);
	const wrap =
		<A>(fn: (args: A) => Promise<object> | object) =>
		async (args: A): Promise<CallToolResult> => {
			try {
				return ok(await fn(args));
			} catch (err) {
				return fail(err, (s) => service.redact(s));
			}
		};

	server.registerTool(
		'get_server_info',
		{
			title: 'Server and Mac environment status',
			description: 'Reports service version, OS, CPU architecture, Node/npm, browser, storage (relative to the service working directory) and limits. Never downloads anything.',
			inputSchema: z.strictObject({}),
			outputSchema: {
				server: z.object({name: z.string(), version: z.string(), startedAt: z.string()}),
				platform: z.object({os: z.string(), release: z.string(), arch: z.string()}).loose(),
				toolchain: z.record(z.string(), z.unknown()),
				browser: z.record(z.string(), z.unknown()),
				storage: z.record(z.string(), z.unknown()),
				allowedRoots: z.array(z.string()),
				limits: z.record(z.string(), z.unknown()),
				jobs: z.object({queued: z.number(), running: z.number()}),
				recoveryIssues: z.array(z.record(z.string(), z.unknown())),
			},
			annotations: {readOnlyHint: true},
		},
		wrap(() => service.serverInfo()),
	);

	server.registerTool(
		'prepare_project',
		{
			title: 'Prepare the Mac environment for a project',
			description: 'Snapshots the shared project, installs its dependencies on the Mac with npm ci (reused when package.json, package-lock.json and the Mac runtime are unchanged) and ensures the browser. Returns a jobId immediately; poll get_render_job.',
			inputSchema: z.strictObject({project, entry}),
			outputSchema: submitOutput,
		},
		wrap((a: {project: string; entry: string}) => service.submit('prepare', a)),
	);

	server.registerTool(
		'list_compositions',
		{
			title: 'List compositions',
			description: 'Bundles the current project sources in the prepared Mac environment and returns composition IDs with size, fps and duration. Fails with PROJECT_NOT_READY if prepare_project has not succeeded for the current dependencies, PROJECT_BUSY if another operation holds the project.',
			inputSchema: z.strictObject({project, entry, inputProps}),
			outputSchema: {
				project: z.string(),
				projectVersion: z.string(),
				compositions: z.array(
					z.object({
						id: z.string(),
						width: z.number(),
						height: z.number(),
						fps: z.number(),
						durationInFrames: z.number(),
						durationInSeconds: z.number(),
					}),
				),
			},
			annotations: {readOnlyHint: true},
		},
		wrap((a: {project: string; entry: string; inputProps?: Record<string, unknown>}) => service.listCompositions(a)),
	);

	server.registerTool(
		'render_still',
		{
			title: 'Render a PNG preview frame',
			description: 'Queues a PNG render of one frame into the project out/ directory. Returns a jobId immediately; the job succeeds only after the PNG was decoded and delivered.',
			inputSchema: z.strictObject({
				project,
				entry,
				compositionId,
				frame: z.number().int().min(0).optional().describe('Frame number (default 0).'),
				inputProps,
				output: z.string().min(1).describe('PNG path inside out/, e.g. "out/preview.png". Existing files are never overwritten.'),
			}),
			outputSchema: submitOutput,
		},
		wrap((a: {project: string; entry: string; compositionId: string; frame?: number; inputProps?: Record<string, unknown>; output: string}) =>
			service.submit('still', a),
		),
	);

	server.registerTool(
		'submit_render',
		{
			title: 'Render an MP4 (H.264)',
			description: 'Queues an MP4/H.264 render with the project-local Remotion CLI. Returns a jobId immediately; poll get_render_job. The artifact is verified (ffprobe + full decode) before it appears in out/.',
			inputSchema: z.strictObject({
				project,
				entry,
				compositionId,
				inputProps,
				output: z.string().min(1).describe('MP4 path inside out/, e.g. "out/final.mp4". Existing files are never overwritten.'),
			}),
			outputSchema: submitOutput,
		},
		wrap((a: {project: string; entry: string; compositionId: string; inputProps?: Record<string, unknown>; output: string}) =>
			service.submit('render', a),
		),
	);

	server.registerTool(
		'get_render_job',
		{
			title: 'Job status, progress, result and logs',
			description: 'Returns status (queued/running/succeeded/failed/cancelled/interrupted), the current phase with progress inside that phase, the artifact or error, and incremental logs from logCursor (pass back log.nextCursor).',
			inputSchema: z.strictObject({
				jobId,
				logCursor: z.number().int().min(0).optional(),
				maxLogBytes: z.number().int().min(1).max(256 * 1024).optional(),
			}),
			outputSchema: {
				jobId: z.string(),
				type: z.enum(['prepare', 'still', 'render']),
				project: z.string(),
				status: jobStatus,
				phase: z.string().nullable(),
				progress: progressShape,
				queuePosition: z.number().nullable(),
				params: z.record(z.string(), z.unknown()),
				createdAt: z.string(),
				startedAt: z.string().nullable(),
				finishedAt: z.string().nullable(),
				cancelRequested: z.boolean(),
				result: z.record(z.string(), z.unknown()).nullable(),
				artifact: z
					.object({
						path: z.string(),
						output: z.string(),
						bytes: z.number(),
						sha256: z.string(),
						media: z.record(z.string(), z.unknown()),
						publishedAt: z.string(),
					})
					.nullable(),
				error: errorShape.nullable(),
				warnings: z.array(z.string()),
				log: z.object({
					text: z.string(),
					cursor: z.number(),
					nextCursor: z.number(),
					truncatedBefore: z.boolean(),
					hasMore: z.boolean(),
				}),
			},
			annotations: {readOnlyHint: true},
		},
		wrap((a: {jobId: string; logCursor?: number; maxLogBytes?: number}) => service.getJob(a.jobId, a.logCursor, a.maxLogBytes)),
	);

	server.registerTool(
		'cancel_render_job',
		{
			title: 'Cancel a job',
			description: 'Cancels a queued job, or stops a running job and all of its processes. Finished jobs keep their state; delivered artifacts are never removed.',
			inputSchema: z.strictObject({jobId}),
			outputSchema: {
				jobId: z.string(),
				accepted: z.boolean(),
				status: jobStatus,
				reason: z.string().optional(),
			},
		},
		wrap((a: {jobId: string}) => service.cancelJob(a.jobId)),
	);

	server.registerTool(
		'cleanup_project',
		{
			title: 'Delete a project\'s Mac cache',
			description: 'Deletes only .remotion-mcp/cache/projects/<project-id>/ (workspace copies, node_modules, temp files). Keeps job records, the shared browser and everything in the shared project, including out/. Refused with PROJECT_BUSY while the project has operations.',
			inputSchema: z.strictObject({project}),
			outputSchema: {
				project: z.string(),
				projectId: z.string(),
				status: z.enum(['cleaned', 'partial', 'nothing_to_clean']),
				removed: z.array(z.string()),
				reclaimedBytes: z.number(),
				failures: z.array(z.object({path: z.string(), error: z.string()})),
			},
			annotations: {destructiveHint: true, idempotentHint: true},
		},
		wrap((a: {project: string}) => service.cleanupProject(a)),
	);

	return server;
};
