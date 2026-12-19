/**
 * Structured business errors. Every failure that reaches an MCP client carries a
 * stable `code`, a readable `message` and actionable `details`.
 */
export type ErrorCode =
	| 'ARTIFACT_INVALID' | 'ARTIFACT_CAPACITY' | 'ARTIFACT_NOT_FOUND' | 'ARTIFACT_EXPIRED' | 'ARTIFACT_UNAVAILABLE' | 'DOWNLOAD_BUSY'
	| 'UPLOAD_TOO_LARGE' | 'UPLOAD_BUSY' | 'UPLOAD_INVALID' | 'PROJECT_CAPACITY'
	| 'INVALID_ARGUMENT'
	| 'PROJECT_PATH_INVALID'
	| 'PROJECT_PATH_NOT_ALLOWED'
	| 'PROJECT_NOT_FOUND'
	| 'PROJECT_EXPIRED'
	| 'PROJECT_NOT_READY'
	| 'PROJECT_BUSY'
	| 'PROJECT_MANIFEST_REQUIRED'
	| 'PROJECT_LOCK_REQUIRED'
	| 'PROJECT_DEPENDENCY_MISSING'
	| 'UNSUPPORTED_LOCAL_DEPENDENCY'
	| 'SNAPSHOT_SYMLINK_UNSUPPORTED'
	| 'SNAPSHOT_UNSUPPORTED_FILE'
	| 'SNAPSHOT_TOO_LARGE'
	| 'SOURCE_CHANGED'
	| 'ENTRY_NOT_FOUND'
	| 'OUTPUT_PATH_INVALID'
	| 'OUTPUT_EXISTS'
	| 'OUTPUT_WRITE_FAILED'
	| 'TOOLCHAIN_UNAVAILABLE'
	| 'DEPENDENCY_INSTALL_FAILED'
	| 'REMOTION_VERSION_MISMATCH'
	| 'PROJECT_CONFIG_INVALID'
	| 'PLATFORM_BINARY_FAILED'
	| 'BROWSER_UNAVAILABLE'
	| 'BUNDLE_FAILED'
	| 'COMPOSITION_NOT_FOUND'
	| 'COMPOSITIONS_FAILED'
	| 'FRAME_TIMEOUT'
	| 'FRAME_OUT_OF_RANGE'
	| 'ASSET_LOAD_FAILED'
	| 'RENDER_FAILED'
	| 'VERIFY_FAILED'
	| 'PUBLISH_VERIFY_FAILED'
	| 'OPERATION_TIMEOUT'
	| 'JOB_NOT_FOUND'
	| 'JOB_CANCELLED'
	| 'INTERRUPTED'
	| 'STORAGE_FAILED'
	| 'INTERNAL_ERROR';

export class ToolError extends Error {
	readonly code: ErrorCode;
	readonly details: Record<string, unknown>;

	constructor(code: ErrorCode, message: string, details: Record<string, unknown> = {}) {
		super(message);
		this.name = 'ToolError';
		this.code = code;
		this.details = details;
	}

	toJSON(): ErrorPayload {
		return {code: this.code, message: this.message, details: this.details};
	}
}

export type ErrorPayload = {
	code: ErrorCode;
	message: string;
	details: Record<string, unknown>;
};

export const toErrorPayload = (err: unknown): ErrorPayload => {
	if (err instanceof ToolError) {
		return err.toJSON();
	}
	return {
		code: 'INTERNAL_ERROR',
		message: err instanceof Error ? err.message : String(err),
		details: {},
	};
};

export const isNodeError = (err: unknown, code?: string): err is NodeJS.ErrnoException => {
	return (
		err instanceof Error &&
		typeof (err as NodeJS.ErrnoException).code === 'string' &&
		(code === undefined || (err as NodeJS.ErrnoException).code === code)
	);
};
