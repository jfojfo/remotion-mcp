import type {ProcessRecord} from './process.js';

export const PHASES = ['snapshot', 'install', 'bundle', 'render', 'verify', 'publish'] as const;
export type Phase = (typeof PHASES)[number];

export type PhaseProgress = {
	/** Sub-step inside the phase, e.g. `npm ci`, `browser`, `encode`. */
	step?: string;
	current?: number;
	total?: number;
	/** 0..1 within the current phase only. */
	ratio?: number;
};

/** What a long operation needs from its owner (job runner or synchronous tool call). */
export type OpContext = {
	opId: string;
	signal: AbortSignal;
	log: (line: string) => void;
	progress: (phase: Phase, progress?: PhaseProgress) => void;
	trackProcess: (record: ProcessRecord | null) => void;
	/** Redacts text before it is put into error details. */
	redact: (text: string) => string;
	/** Adds path rules for this operation (workspace, temp dir). */
	addRedactionRules: (rules: {from: string; to: string}[]) => void;
	tail: () => string[];
};
