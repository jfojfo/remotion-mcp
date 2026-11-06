import {defineConfig} from 'vitest/config';

export default defineConfig({
	test: {
		include: ['tests/features/**/*.test.ts'],
		testTimeout: 10 * 60_000,
		hookTimeout: 15 * 60_000,
		// Real npm installs and browser renders: one file at a time keeps timings meaningful.
		fileParallelism: false,
		pool: 'forks',
	},
});
