declare module 'proper-lockfile' {
	export interface LockOptions {
		retries?: {
			retries: number;
			minTimeout?: number;
			maxTimeout?: number;
			factor?: number;
		};
		lockfilePath?: string;
		stale?: number;
		/** Refresh interval, clamped to 1000 ms .. `stale / 2`. */
		update?: number;
		timeout?: number;
		realpath?: boolean;
		fs?: typeof import('node:fs');
		/** Called from the refresh timer; the default throws there. */
		onCompromised?: (err: Error) => void;
	}
	export function lock(
		directory: string,
		options?: LockOptions,
	): Promise<() => Promise<void>>;
	export function lockSync(
		directory: string,
		options?: LockOptions,
	): () => void;
	export function unlock(
		directory: string,
		options?: LockOptions,
	): Promise<void>;
}
