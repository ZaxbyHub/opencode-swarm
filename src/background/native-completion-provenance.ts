/**
 * Object-keyed provenance for native v2 completion error text. The parser and
 * parked-completion applier attach this only after validating their respective
 * host or durable source; ordinary message parts carry no marker.
 */
export interface NativeCompletionProviderErrorProvenance {
	readonly errorText: string;
	readonly transient: boolean;
}

const nativeCompletionProviderErrors = new WeakMap<
	object,
	NativeCompletionProviderErrorProvenance
>();

export function markNativeCompletionProviderError(
	value: object,
	provenance: NativeCompletionProviderErrorProvenance,
): void {
	if (provenance.errorText.length > 4096) return;
	nativeCompletionProviderErrors.set(value, {
		errorText: provenance.errorText,
		transient: provenance.transient,
	});
}

export function getNativeCompletionProviderError(
	value: unknown,
): NativeCompletionProviderErrorProvenance | undefined {
	if (value === null || typeof value !== 'object') return undefined;
	return nativeCompletionProviderErrors.get(value);
}
