import fsp from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ToolError} from './errors.js';

/** guide/ sits next to helpers/ in both the checkout and the packaged app/ directory. */
export const GUIDE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'guide');

/** Topic → one-line summary. Every topic is a file guide/<topic>.md. */
export const GUIDE_TOPICS = new Map([
	['contract', 'What an uploaded Remotion project must contain and the rules its code must follow, with a minimal working example. Read before writing or packing a project.'],
	['workflow', 'Order of HTTP calls and MCP tools: pack, upload, prepare, inspect, render, download/verify, clean up; failure codes and fixes.'],
]);

export const normalizeTopic = (topic: string) => topic.trim().toLowerCase();

export const readGuide = async (topic: string) => {
	const key = normalizeTopic(topic);
	if (!GUIDE_TOPICS.has(key)) {
		throw new ToolError('INVALID_ARGUMENT', `Unknown guide topic "${topic}". Topics: ${[...GUIDE_TOPICS.keys()].join(', ')}.`, {topics: [...GUIDE_TOPICS.keys()]});
	}
	return fsp.readFile(path.join(GUIDE_DIR, `${key}.md`), 'utf8');
};

/** Pointer included in get_server_info so clients that start there find the guide. */
export const guideInfo = () => ({
	tool: 'get_guide',
	readFirst: 'Call get_guide with topic "contract" before writing or uploading a project, and "workflow" for the order of calls.',
	topics: Object.fromEntries(GUIDE_TOPICS),
});
