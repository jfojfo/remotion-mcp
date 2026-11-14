import {performance} from 'node:perf_hooks';
import type {Phase, PhaseProgress} from './context.js';

export type TimingSnapshot = {
	elapsedMs: number;
	phaseElapsedMs: number;
	phaseDurationsMs: Partial<Record<Phase, number>>;
	renderFps: number | null;
	frameEtaSeconds: number | null;
};

/** Monotonic, phase-local measurements. No claim about total job ETA. */
export class JobTiming {
	private started: number;
	private phaseStarted: number;
	private phase: Phase = 'snapshot';
	private step: string | undefined;
	private durations: Partial<Record<Phase, number>> = {};
	private samples: {at: number; frame: number}[] = [];
	private total = 0;
	constructor(private readonly clock = () => performance.now()) {
		this.started = this.phaseStarted = clock();
	}

	update(phase: Phase, progress: PhaseProgress = {}) {
		const at = this.clock();
		if (phase !== this.phase) {
			this.durations[this.phase] = (this.durations[this.phase] ?? 0) + at - this.phaseStarted;
			this.phaseStarted = at;
			this.phase = phase;
		}
		if (phase !== 'render' || progress.step !== this.step || (progress.current ?? 0) < (this.samples.at(-1)?.frame ?? 0)) this.samples = [];
		this.step = progress.step;
		if (phase === 'render' && progress.step === 'frames' && progress.current !== undefined) {
			this.total = progress.total ?? 0;
			if (this.samples.at(-1)?.frame !== progress.current) this.samples.push({at, frame: progress.current});
			while (this.samples.length > 2 && this.samples[1].at < at - 10_000) this.samples.shift();
		}
	}

	snapshot(finished = false): TimingSnapshot {
		const at = this.clock();
		const first = this.samples[0];
		const last = this.samples.at(-1);
		const valid = !finished && this.phase === 'render' && this.step === 'frames' && first && last && last.at - first.at >= 500 && last.frame > first.frame && at - last.at < 15_000;
		const fps = valid ? (last.frame - first.frame) * 1000 / (last.at - first.at) : null;
		return {
			elapsedMs: Math.round(at - this.started),
			phaseElapsedMs: Math.round(at - this.phaseStarted),
			phaseDurationsMs: Object.fromEntries(Object.entries({...this.durations, [this.phase]: (this.durations[this.phase] ?? 0) + at - this.phaseStarted}).map(([k, v]) => [k, Math.round(v)])),
			renderFps: fps === null ? null : Math.round(fps * 100) / 100,
			frameEtaSeconds: fps === null || !last ? null : Math.max(0, (this.total - last.frame) / fps),
		};
	}
}
