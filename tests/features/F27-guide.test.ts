import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {PNG} from 'pngjs';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {GUIDE_DIR, GUIDE_TOPICS} from '../../src/guide.js';
import {call, connect, makeSandbox, REAL_NPM_CACHE, seedManagedBrowser, startServer, testBrowserConfig, writeServiceConfig, type RunningServer, type Sandbox} from '../helpers/harness.js';

const guide = (topic: string) => fs.readFileSync(path.join(GUIDE_DIR, `${topic}.md`), 'utf8');

/** Pixels brighter than 200 in luma: the example's white title. Blue dots stay below it. */
const brightPixels = (png: Buffer) => {
	const img = PNG.sync.read(png);
	let n = 0;
	for (let i = 0; i < img.data.length; i += 4) {
		if (0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2] > 200) n++;
	}
	return n;
};

describe('F27 self-documentation: get_guide topics and the contract example', () => {
	let sb: Sandbox, server: RunningServer, client: Awaited<ReturnType<typeof connect>>, base: string;
	beforeAll(async () => {
		sb = makeSandbox('f27');
		writeServiceConfig(sb, {...testBrowserConfig(), allowedRoots: [], defaultDelivery: 'download'});
		seedManagedBrowser(sb);
		server = await startServer(sb); client = await connect(server.url);
		// The HTTP base exactly as topic "workflow" derives it.
		base = server.url.replace(/\/mcp$/, '');
	});
	afterAll(async () => { await client?.close(); await server?.stop(); });

	it('points to the guide from instructions, get_server_info and tool descriptions', async () => {
		expect(client.getInstructions()).toMatch(/^Before writing, packing or uploading a Remotion project, call get_guide with topic "contract"/);
		const {tools} = await client.listTools();
		const tool = tools.find((t) => t.name === 'get_guide');
		for (const topic of GUIDE_TOPICS.keys()) expect(tool?.description).toContain(`"${topic}"`);
		expect(tools.find((t) => t.name === 'prepare_project')?.description).toMatch(/get_guide topic "contract"/);
		const info = await call(client, 'get_server_info');
		expect(info.isError, info.text).toBe(false);
		expect(Object.keys(info.data.guide.topics)).toEqual([...GUIDE_TOPICS.keys()]);
		expect(fs.readdirSync(GUIDE_DIR).sort()).toEqual([...GUIDE_TOPICS.keys()].map((t) => `${t}.md`).sort());
	});

	it('serves every topic byte-exact, normalizes case/spaces and rejects unknown topics with the list', async () => {
		for (const topic of GUIDE_TOPICS.keys()) {
			const res = await call(client, 'get_guide', {topic});
			expect(res.text).toBe(guide(topic));
			expect(res.data).toEqual({topic, markdown: guide(topic)});
		}
		const spaced = await call(client, 'get_guide', {topic: ' Workflow '});
		expect(spaced.text).toBe(guide('workflow'));
		expect(spaced.data.topic).toBe('workflow');
		for (const topic of ['nope', 'constructor', '__proto__', 'toString']) {
			const res = await call(client, 'get_guide', {topic});
			expect(res.isError).toBe(true);
			expect(res.text).toContain('Topics: contract, workflow');
		}
	});

	it('the contract example, packed and uploaded as documented, prepares and renders without warnings', async () => {
		const files = [...guide('contract').matchAll(/```\w+ title="([^"]+)"\n([\s\S]*?)```/g)].map((m) => [m[1], m[2]] as const);
		expect(files.map(([name]) => name)).toEqual(['package.json', 'src/index.ts', 'src/Root.tsx', 'src/Title.tsx']);
		const dir = path.join(sb.root, 'my-video');
		for (const [name, body] of files) {
			fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive: true});
			fs.writeFileSync(path.join(dir, name), body);
		}
		// "run npm install": a full install also leaves node_modules behind, which the pack command must exclude.
		execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts'], {cwd: dir, env: {...process.env, npm_config_cache: REAL_NPM_CACHE}, stdio: 'pipe'});
		expect(fs.existsSync(path.join(dir, 'package-lock.json'))).toBe(true);
		// Clutter a real project has: excluded entries (the upload rejects any that slip through)
		// next to nested out/ and dist/ directories that must survive packing.
		const clutter = ['.vscode/settings.json', '.DS_Store', 'src/.DS_Store', 'out/old.mp4', 'dist/x.js', '.cache/x', 'src/._Title.tsx'];
		const kept = ['src/out/keep.txt', 'public/dist/keep.txt'];
		for (const rel of [...clutter, ...kept]) {
			fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
			fs.writeFileSync(path.join(dir, rel), 'x');
		}

		// The pack command exactly as topic "workflow" shows it (GNU tar on Linux, bsdtar on macOS).
		const pack = /```bash\n\s*(cd \.\/my-video && find[\s\S]*?)\n\s*```/.exec(guide('workflow'))?.[1];
		expect(pack, 'workflow lost its pack command').toBeTruthy();
		const packInto = (source: string, archive: string) => execFileSync('sh', ['-c', pack!.replace('./my-video', source).replace('/tmp/project.tar.gz', archive)], {stdio: 'pipe'});
		const upload = async (archive: string) => {
			const res = await fetch(`${base}/projects?name=my-video`, {method: 'POST', headers: {'Content-Type': 'application/gzip'}, body: fs.readFileSync(archive)});
			return {status: res.status, body: await res.json()};
		};
		const archive = path.join(sb.root, 'project.tar.gz');
		packInto(dir, archive);
		const listing = execFileSync('tar', ['-tzf', archive], {encoding: 'utf8'}).split('\n').filter(Boolean).map((e) => e.replace(/^\.\//, ''));
		for (const rel of kept) expect(listing).toContain(rel);
		const uploaded = await upload(archive);
		expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(201);
		expect(uploaded.body.files).toBe(listing.length);
		const project = uploaded.body.project, entry = 'src/index.ts';

		// Documented rejection: a symlink is packed as a link and the error names it in details.path.
		const linked = path.join(sb.root, 'linked');
		fs.cpSync(dir, linked, {recursive: true, filter: (src) => !src.includes('node_modules')});
		fs.symlinkSync('Title.tsx', path.join(linked, 'src/Alias.tsx'));
		packInto(linked, path.join(sb.root, 'linked.tar.gz'));
		const rejected = await upload(path.join(sb.root, 'linked.tar.gz'));
		expect(rejected.status).toBe(400);
		expect(rejected.body).toMatchObject({error: 'UPLOAD_INVALID', details: {path: 'src/Alias.tsx'}});

		// Poll the way topic "workflow" says: waitMs 20000, sinceRevision, default (summary) view.
		const poll = async (jobId: string) => {
			let revision: number | undefined;
			for (const deadline = Date.now() + 10 * 60_000; Date.now() < deadline;) {
				const res = await call(client, 'get_render_job', {jobId, waitMs: 20000, ...(revision === undefined ? {} : {sinceRevision: revision})});
				expect(res.isError, res.text).toBe(false);
				expect(res.data.view).toBe('summary');
				if (['succeeded', 'failed', 'cancelled', 'interrupted'].includes(res.data.status)) return res.data;
				revision = res.data.revision;
			}
			throw new Error(`job ${jobId} did not finish`);
		};
		const prepared = await poll((await call(client, 'prepare_project', {project, entry})).data.jobId);
		expect(prepared.status, JSON.stringify(prepared.error)).toBe('succeeded');
		expect(prepared.warnings).toEqual([]);
		expect(typeof prepared.result.dependenciesReused).toBe('boolean');
		expect(prepared.result.versions).toBeUndefined();
		const details = await call(client, 'get_render_job', {jobId: prepared.jobId, view: 'details'});
		expect(details.data.result.versions.remotion).toBe('4.0.541');

		// Called right after the job reports succeeded: the project must not still be busy.
		const listed = await call(client, 'list_compositions', {project, entry});
		expect(listed.isError, listed.text).toBe(false);
		expect(listed.data.compositions).toEqual([{id: 'Title', width: 1280, height: 720, fps: 30, durationInFrames: 90, durationInSeconds: 3}]);

		const still = async (frame: number) => {
			const sub = await call(client, 'render_still', {project, entry, compositionId: 'Title', frame});
			const job = await poll(sub.data.jobId);
			expect(job.status, JSON.stringify(job.error)).toBe('succeeded');
			expect(job.warnings).toEqual([]);
			const res = await fetch(base + job.artifact.downloadPath);
			expect(res.status).toBe(200);
			const bytes = Buffer.from(await res.arrayBuffer());
			expect(bytes.length).toBe(job.artifact.bytes);
			expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(job.artifact.sha256);
			return brightPixels(bytes);
		};
		// Frame 0 precedes the title's <Sequence>: a dark frame is the negative control for the threshold.
		expect(await still(0)).toBe(0);
		expect(await still(60)).toBeGreaterThan(20_000);

		const sub = await call(client, 'submit_render', {project, entry, compositionId: 'Title', frameRange: [0, 29], scale: 0.5, output: 'out/final.mp4'});
		const video = await poll(sub.data.jobId);
		expect(video.status, JSON.stringify(video.error)).toBe('succeeded');
		expect(video.warnings).toEqual([]);
		expect(video.artifact.media).toMatchObject({format: 'mp4', videoCodec: 'h264', frames: 30, width: 640, height: 360, fps: 30});

		const cleaned = await call(client, 'cleanup_project', {project});
		expect(cleaned.isError, cleaned.text).toBe(false);
		expect(cleaned.data.status).toBe('cleaned');
	});
});
