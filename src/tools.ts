import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {z} from 'zod';
import {toErrorPayload} from './errors.js';
import type {Service, JobQuery} from './service.js';
import {previewFields, videoFields, contactFields, glSchema} from './render-options.js';
import {SERVER_NAME, SERVER_VERSION} from './version.js';
import {GUIDE_TOPICS, guideInfo, normalizeTopic, readGuide} from './guide.js';

export const TOOL_NAMES = [
	'get_guide',
	'get_server_info',
	'prepare_project',
	'list_compositions',
	'render_still',
	'render_contact_sheet',
	'submit_render',
	'get_render_job',
	'cancel_render_job',
	'cleanup_project',
	'list_project_revisions',
	'delete_project_revision',
] as const;

const project = z
	.string()
	.min(3)
	.describe('Immutable uploaded project handle returned by HTTP POST /projects or the client upload command (upload:<id>/<revision>). Call get_server_info and read fileTransfer for upload/download routes, authentication, archive requirements, limits and examples. Also accepts a legacy Home-relative shared project path, e.g. "~/work/project/demo"; only legacy paths are resolved against the server account\'s Home.');
const entry = z.string().min(1).default('src/index.ts').describe('Entry file relative to the project root, default "src/index.ts".');
const inputProps = z
	.record(z.string(), z.unknown())
	.optional()
	.describe('JSON-serializable input props passed to the composition.');
const compositionId = z.string().min(1).describe('Composition ID as returned by list_compositions.');
const jobId = z.string().min(1).describe('Job ID returned by prepare_project, render_still, render_contact_sheet or submit_render.');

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
	queuePosition: z.number(),
	jobId: z.string(),
	status: jobStatus,
	type: z.enum(['prepare', 'still', 'render', 'contact']),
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
export const buildMcpServer = (service: Service, signal?: AbortSignal): McpServer => {
	const server = new McpServer(
		{name: SERVER_NAME, version: SERVER_VERSION},
		{
			instructions:
				'Before writing, packing or uploading a Remotion project, call get_guide with topic "contract" (what the project must contain and the rules its code must follow, with a working example) and topic "workflow" (the order of HTTP and tool calls, and what each error code means). Remote Remotion renderer. Call get_server_info and read fileTransfer for complete independent HTTP upload/download/delete instructions, current limits and examples. There are no MCP file-upload/download tools; only metadata and render control use MCP. Workflow: prepare_project → get_render_job until succeeded → list_compositions → render_still / render_contact_sheet / submit_render → query get_render_job until succeeded → download the artifact via its public HTTP downloadPath without Authorization and verify its sha256 on the client → cleanup_project when done. Status defaults to a small summary; request view:details for logs. Rendering supports inclusive frameRange, H.264 MP4, ProRes MOV and audio-only WAV. Projects require package-lock.json. HTTP POST /projects uploads tar.gz projects and returns immutable project handles; shared paths are legacy. File bytes travel over separate HTTP routes and do not enter MCP results. Default delivery is download; output is a logical out/ path, not a write into the project. Explicit delivery:shared keeps legacy behavior. Artifact GET/HEAD needs no Bearer token or signed URL; do not extract MCP credentials for downloads. Project upload POST and artifact GET/HEAD need no authentication. MCP calls and project deletion still require Bearer authentication. tools/list includes frameRange, delivery and encoding options on submit_render, and view/waitMs on get_render_job; refresh cached tool definitions after reconnecting.',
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
		'get_guide',
		{
			title: 'Usage guide for this server',
			description: `Returns a usage guide topic as Markdown, written for clients of this MCP server. Topics: ${[...GUIDE_TOPICS].map(([topic, summary]) => `"${topic}" (${summary})`).join('; ')}. Read "contract" before writing or uploading a project.`,
			inputSchema: z.strictObject({topic: z.string().min(1).max(100).describe(`One of: ${[...GUIDE_TOPICS.keys()].join(', ')}. Case and surrounding spaces are ignored.`)}),
			outputSchema: {topic: z.string(), markdown: z.string()},
			annotations: {readOnlyHint: true},
		},
		async ({topic}: {topic: string}): Promise<CallToolResult> => {
			try {
				const markdown = await readGuide(topic);
				// Text content is the Markdown itself, so clients that ignore structuredContent read it directly.
				return {content: [{type: 'text', text: markdown}], structuredContent: {topic: normalizeTopic(topic), markdown}};
			} catch (err) {
				return fail(err, (s) => service.redact(s));
			}
		},
	);

	server.registerTool(
		'get_server_info',
		{
			title: 'Server and render environment status',
			description: 'Reports service version, environment and limits. guide names the get_guide topics to read before writing a project. Read fileTransfer for the complete independent HTTP upload/download/delete contract: base URL resolution, authentication, tar.gz layout/exclusions, current limits, response fields, Range/resume, checksum verification, errors and curl/MCP examples. File bytes never pass through this tool.',
			inputSchema: z.strictObject({}),
			outputSchema: {
				server: z.object({name: z.string(), version: z.string(), startedAt: z.string()}),
				guide: z.object({tool: z.literal('get_guide'), readFirst: z.string(), topics: z.record(z.string(), z.string())}).describe('Where the usage guide is: call get_guide with each topic.'),
				platform: z.object({os: z.string(), release: z.string(), arch: z.string()}).loose(),
				toolchain: z.record(z.string(), z.unknown()),
				browser: z.record(z.string(), z.unknown()),
				fileTransfer: z.object({
					transport: z.literal('http'),
					fileBytesInMcp: z.literal(false),
					baseUrl: z.string(),
					baseUrlExample: z.record(z.string(), z.string()),
					upload: z.record(z.string(), z.unknown()),
					download: z.record(z.string(), z.unknown()),
					deleteProject: z.record(z.string(), z.unknown()),
					errors: z.record(z.string(), z.unknown()),
					examples: z.record(z.string(), z.unknown()),
				}).describe('Complete client-facing HTTP file transfer contract, including live configured limits and usage examples; no credentials or file contents.'),
				storage: z.record(z.string(), z.unknown()),
				allowedRoots: z.array(z.string()),
				limits: z.record(z.string(), z.unknown()),
				jobs: z.object({queued: z.number(), running: z.number()}),
				recoveryIssues: z.array(z.record(z.string(), z.unknown())),
			},
			annotations: {readOnlyHint: true},
		},
		wrap(async () => ({guide: guideInfo(), ...(await service.serverInfo())})),
	);

	server.registerTool(
		'prepare_project',
		{
			title: 'Prepare the server environment for a project',
			description: 'The project must follow get_guide topic "contract" (npm lock file, required packages, one Remotion version). Snapshots the uploaded revision or legacy shared project, installs its dependencies on the server with npm ci (reused when package.json, package-lock.json and the server runtime are unchanged) and ensures the browser. Returns a jobId immediately; poll get_render_job.',
			inputSchema: z.strictObject({project, entry}),
			outputSchema: submitOutput,
		},
		wrap((a: {project: string; entry: string}) => service.submit('prepare', a)),
	);

	server.registerTool(
		'list_compositions',
		{
			title: 'List compositions',
			description: 'Bundles the current project sources in the prepared server environment and returns composition IDs with size, fps and duration. Fails with PROJECT_NOT_READY if prepare_project has not succeeded for the current dependencies, PROJECT_BUSY if another operation holds the project.',
			inputSchema: z.strictObject({project, entry, inputProps, gl: glSchema.optional()}),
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
			description: 'Queues a PNG render of one frame. Parameters: project, entry, compositionId, frame, inputProps, timeoutInMilliseconds, scale, gl, delivery, overwrite, output. output is a logical PNG name, not a project file. Retrieve with public HTTP GET/HEAD at artifact.downloadPath; no Authorization header is required. delivery:shared and overwrite are legacy shared-output options only. Default delivery stores an immutable server artifact for HTTP download. Returns a jobId immediately; the job succeeds only after the PNG was decoded and delivered.',
			inputSchema: z.strictObject({
				project,
				entry,
				compositionId,
				frame: z.number().int().min(0).optional().describe('Frame number (default 0).'),
				inputProps,
				...previewFields,
				output: z.string().min(1).optional().describe('Logical PNG path inside out/, default out/still.png.'),
			}),
			outputSchema: submitOutput,
		},
		wrap((a: Parameters<Service['submit']>[1]) =>
			service.submit('still', a),
		),
	);

	server.registerTool('render_contact_sheet', {
		title: 'Render a labelled PNG contact sheet',
		description: 'Queues 1..24 distinct frames in caller order, sharing one snapshot, bundle and browser. Parameters: project, entry, compositionId, inputProps, frames, columns, scale, gl, delivery, overwrite, output. Default delivery:download returns a public HTTP downloadPath; output is a logical name. delivery:shared and overwrite are legacy options. Produces a verified PNG labelled with frame numbers and seconds. Default scale 0.25, columns 3; at most 16 million pixels including labels. Frame errors retry once and appear as ERR cells with result.partial; failFast:true stops immediately.',
		inputSchema: z.strictObject({project, entry, compositionId, inputProps, ...contactFields, output: z.string().min(1).optional().describe('Logical PNG path inside out/, default out/contact-sheet.png.')}),
		outputSchema: submitOutput,
	}, wrap((a: Parameters<Service['submit']>[1]) => service.submit('contact', a)));

	server.registerTool(
		'submit_render',
		{
			title: 'Render H.264 MP4, ProRes MOV or WAV audio',
			description: 'Queues a project-local CLI render. Parameters: project, entry, compositionId, inputProps, output, frameRange, concurrency, timeoutInMilliseconds, codec, crf, scale, pixelFormat, colorSpace, imageFormat, x264Preset, videoBitrate, maxRate, bufferSize, proResProfile, hardwareAcceleration, gl, delivery, overwrite. Default delivery:download stores an immutable artifact; output is a logical name and does not write into project out/. Retrieve with public HTTP GET/HEAD at artifact.downloadPath; no Authorization header is required. frameRange is zero-based and inclusive; omitted renders the full composition. Per-call encoding options override project defaults. H.264 requires .mp4; ProRes requires .mov and uses proResProfile. WAV renders the audio track alone and requires .wav. Verified by ffprobe and full decode before publishing. For delivery:shared only, existing files require overwrite:true.',
			inputSchema: z.strictObject({
				project,
				entry,
				compositionId,
				inputProps,
				...videoFields,
				output: z.string().min(1).optional().describe('Logical path inside out/: .mp4 for H.264 (default), .mov for ProRes, .wav for audio only.'),
			}),
			outputSchema: submitOutput,
		},
		wrap((a: Parameters<Service['submit']>[1]) =>
			service.submit('render', a),
		),
	);

	server.registerTool(
		'get_render_job',
		{
			title: 'Job status, progress, result and logs',
			description: 'Parameters: jobId, view, waitMs, waitFor, sinceRevision, logCursor, maxLogBytes. Defaults to view:summary with no log text and bounded diagnostics. view:details retrieves full metadata and incremental logs (default 8 KiB; pass log.nextCursor unchanged for the same job). Explicit log parameters imply details for compatibility. waitMs up to 20000 waits for a revision change by default. waitFor:terminal ignores progress and waits for completion; waitFor:phase also returns on a phase or status change. frameEtaSeconds estimates only the remaining frame render stage, not the whole job. A succeeded download artifact has a public HTTP downloadPath: use ordinary HTTP GET/HEAD without Authorization; do not extract MCP credentials.',
			inputSchema: z.strictObject({
				jobId,
				view: z.enum(['summary', 'details']).optional().describe('summary (default): bounded status/progress/result and no log text. details: full metadata and incremental log text. Explicit logCursor/maxLogBytes imply details if view is omitted.'),
				waitMs: z.number().int().min(0).max(20_000).optional().describe('Wait up to 20000 ms for a revision change or terminal state; default 0. Disconnecting this wait does not cancel the job.'),
				waitFor: z.enum(['revision', 'phase', 'terminal']).optional().describe('Wake condition during waitMs. phase and terminal start at the current status and ignore sinceRevision.'),
				sinceRevision: z.number().int().nonnegative().optional().describe('Last observed job revision; pair with waitMs to wait for newer progress.'),
				logCursor: z.number().int().min(0).optional().describe('Pass log.nextCursor from the same job unchanged. Oversized/stale cursors are adjusted; do not invent an offset.'),
				maxLogBytes: z.number().int().min(1).max(256 * 1024).optional().describe('Log chunk byte budget, 1..262144; details defaults to 8192 bytes. Logs are omitted in summary.'),
			}),
			outputSchema: {
				jobId: z.string(),
				type: z.enum(['prepare', 'still', 'render', 'contact']),
				project: z.string(),
				status: jobStatus,
				phase: z.string().nullable(),
				progress: progressShape,
				queuePosition: z.number().nullable(),
				inputPropsSha256: z.string().optional(),
				params: z.record(z.string(), z.unknown()),
				createdAt: z.string(),
				startedAt: z.string().nullable(),
				finishedAt: z.string().nullable(),
				updatedAt: z.string(),
				revision: z.number(),
				view: z.enum(['summary', 'details']),
				timing: z.object({elapsedMs: z.number(), phaseElapsedMs: z.number(), phaseDurationsMs: z.record(z.string(), z.number()), renderFps: z.number().nullable(), frameEtaSeconds: z.number().nullable()}).nullable(),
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
						kind: z.enum(['download', 'shared']).optional(), artifactId: z.string().optional(), downloadPath: z.string().optional(), filename: z.string().optional(), mimeType: z.string().optional(), expiresAt: z.string().optional(),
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
					cursorAdjusted: z.boolean().optional(),
					minBytesRequired: z.number().optional(),
				}),
			},
			annotations: {readOnlyHint: true},
		},
		wrap((a: JobQuery) => service.queryJob(a, signal)),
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
			title: 'Delete a project\'s server cache',
			description: 'Deletes only .remotion-mcp/cache/projects/<project-id>/ (workspace copies, node_modules, temp files). Keeps job records, uploaded source revisions, downloadable artifacts, the shared browser and everything in legacy shared projects, including out/. Refused with PROJECT_BUSY while the project has operations. The server also removes caches automatically after the idle period and size limit in get_server_info storage.cache; the next prepare_project reinstalls.',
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

	server.registerTool('list_project_revisions', {
		title: 'List uploaded source revisions',
		description: 'Pass an upload handle to list stored source revisions of the same logical project.',
		inputSchema: z.strictObject({project}),
		outputSchema: {projectId: z.string(), revisions: z.array(z.string())},
		annotations: {readOnlyHint: true},
	}, wrap((a: {project: string}) => service.uploads.listRevisions(a.project)));

	server.registerTool('delete_project_revision', {
		title: 'Delete one uploaded source revision',
		description: 'Deletes the exact upload handle through the authenticated MCP connection. Preserves other revisions, caches and artifacts.',
		inputSchema: z.strictObject({project}),
		outputSchema: {project: z.string(), status: z.literal('deleted')},
		annotations: {destructiveHint: true, idempotentHint: true},
	}, wrap((a: {project: string}) => service.deleteUpload(a.project)));

	return server;
};
