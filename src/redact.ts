// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

const SECRET_PATTERNS: [RegExp, string][] = [
	[/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***'],
	[/(_authToken\s*=\s*)\S+/gi, '$1***'],
	[/(_auth\s*=\s*)\S+/gi, '$1***'],
	[/(_password\s*=\s*)\S+/gi, '$1***'],
	[/\bnpm_[A-Za-z0-9]{36}\b/g, 'npm_***'],
	[/\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, 'gh_***'],
	[/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, '$1***:***@'],
	[/(REMOTION_MCP_TOKEN\s*[=:]\s*)\S+/g, '$1***'],
];

export type PathRule = {from: string; to: string};

/**
 * Replaces server-private absolute paths with client-safe forms and masks credentials.
 * Workspace paths become project-relative so errors point at `src/Root.tsx:3:5`.
 */
export class Redactor {
	private rules: PathRule[];
	private secrets: string[];

	constructor({rules, secrets}: {rules: PathRule[]; secrets: string[]}) {
		// Longest paths first so nested locations win over their parents.
		this.rules = rules
			.filter((r) => r.from.length > 1)
			.sort((a, b) => b.from.length - a.from.length);
		this.secrets = secrets.filter((s) => s.length >= 4);
	}

	with(extra: PathRule[]): Redactor {
		return new Redactor({rules: [...extra, ...this.rules], secrets: this.secrets});
	}

	apply(text: string): string {
		let out = text.replace(ANSI, '');
		for (const secret of this.secrets) {
			out = out.split(secret).join('***');
		}
		for (const [re, rep] of SECRET_PATTERNS) {
			out = out.replace(re, rep);
		}
		for (const {from, to} of this.rules) {
			if (to === '') {
				// Project-relative: drop the prefix including its separator.
				out = out.split(from + '/').join('');
				out = out.split(from).join('.');
			} else {
				out = out.split(from).join(to);
			}
		}
		return out;
	}
}
