import { isV2HostTransientProviderError } from '../../utils/provider-error-classification.js';

interface ForegroundTaskOutput {
	state?: unknown;
	output?: unknown;
}

const hostTransientErrors = new WeakMap<object, string>();

/** Attach provenance to the actual output object passed to the v1 hook. */
export function markForegroundTransientError(
	output: ForegroundTaskOutput,
	hostMessage: string,
): void {
	if (
		output.state === 'error' &&
		output.output === hostMessage &&
		isV2HostTransientProviderError(hostMessage)
	) {
		hostTransientErrors.set(output, hostMessage);
	}
}

export function takeForegroundTransientError(output: unknown): boolean {
	if (typeof output !== 'object' || output === null) return false;
	const markedMessage = hostTransientErrors.get(output);
	if (markedMessage === undefined) return false;
	hostTransientErrors.delete(output);
	const result = output as ForegroundTaskOutput;
	return result.state === 'error' && result.output === markedMessage;
}
