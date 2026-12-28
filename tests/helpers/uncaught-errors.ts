/**
 * Collect errors that no caller could catch. Bun reports a throw from an `fs`
 * callback as `unhandledRejection`, Node as `uncaughtException`.
 */
const EVENTS = ['uncaughtException', 'unhandledRejection'] as const;

export function collectUncaughtErrors(): {
	errors: unknown[];
	stop: () => void;
} {
	const errors: unknown[] = [];
	const onError = (error: unknown): void => {
		errors.push(error);
	};
	for (const event of EVENTS) process.on(event, onError);
	return {
		errors,
		stop: () => {
			for (const event of EVENTS) process.off(event, onError);
		},
	};
}
