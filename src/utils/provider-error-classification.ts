/**
 * Issue #1896 (sub-issue 3): single source of truth for provider/model
 * transient-error classification.
 *
 * Previously the same `TRANSIENT_MODEL_ERROR_PATTERN` + transient-status-code set
 * was duplicated across `src/hooks/guardrails/index.ts`,
 * `src/hooks/guardrails/messages-transform.ts`, and `src/full-auto/oversight.ts`,
 * and NONE recognized provider quota / usage-limit exhaustion — so a role whose
 * model hit its quota mid-run failed the stage outright instead of failing over
 * to a configured fallback model.
 *
 * Design (see the plan critic's M1): QUOTA is a SEPARATE pattern and is combined
 * ONLY inside {@link isTransientProviderError}, which is consumed exclusively by
 * the model-DISPATCH classifiers (the failover helper + oversight/reviewer/runner
 * dispatch paths). The narrow {@link TRANSIENT_MODEL_ERROR_PATTERN} (no quota) is
 * what the guardrails tool-OUTPUT classifier keeps using, so a bash
 * `Disk quota exceeded` (EDQUOT) in tool stdout can never be misread as a
 * transient provider error and trigger a bogus model fallback.
 */

/** v6.33: Known HTTP status codes that indicate transient provider errors. */
export const TRANSIENT_STATUS_CODES = new Set([
	408, 429, 500, 502, 503, 504, 529,
]);

/** Extracts a transient HTTP status code from an error message string. */
export function extractStatusCode(errorMsg: string): number | null {
	const match = errorMsg.match(/\b(408|429|500|502|503|504|529)\b/);
	if (match) {
		return parseInt(match[1], 10);
	}
	return null;
}

/**
 * v6.33: Regex for transient model/provider errors that should trigger bounded
 * retry (and, in the dispatch paths, model fallback). Quota is intentionally
 * NOT here (see the module doc + {@link QUOTA_ERROR_PATTERN}), so tool-output
 * classifiers that import this keep byte-identical behavior for quota tokens.
 *
 * Issue #3022: `model.?unavailable` added — OpenCode v2 hosts report a
 * retired/unknown model id as `Model unavailable: <id>` (error class
 * `SessionRunnerModel.ModelUnavailableError`, provider code `provider.no-route`).
 * `.?` is zero-width-compatible, so the bare class name `ModelUnavailableError`
 * matches too. This cannot fire the guardrails tool-output advisory on plain
 * tool text: `isTransientProviderFailureText` (messages-transform) gates on the
 * `providerFailureMarker` pre-filter first, which carries no model vocabulary.
 */
export const TRANSIENT_MODEL_ERROR_PATTERN =
	/rate.?limit|429|500|502|503|504|529|timeout|overloaded|model.?not.?found|model.?unavailable|temporarily.?unavailable|provider[_\s-]?unavailable|server.?error|network.?connection.?lost|connection.?(refused|reset|timeout|lost)|bad.?gateway|gateway.?timeout|internal.?server.?error|service.?unavailable|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|broken.?pipe|dns(?:[\s_-]+(?:resolution)?)?[\s_-]+fail|name.?not.?resolved|EAI_AGAIN/i;

const CLOUDFLARE_FREE_MODEL_PATTERN =
	/\bmodel\s+@cf\/[^\s:]+\s+is not available on the Workers Free plan\b/i;
const CLOUDFLARE_DAILY_QUOTA_PATTERN =
	/\bused up your daily free allocation of [\d,]+ neurons\b/i;

/**
 * Issue #3022: the requested model does not exist on the provider (retired
 * default, typo, or gated tier). Retrying the SAME model can never succeed, so
 * {@link classifyProviderFailure} routes this vocabulary to `retry_fallback`
 * (advance to the next fallback_models entry) rather than the generic transient
 * branch's `retry_same`. Accepts bare ModelUnavailableError class names and
 * the Workers Free refusal for an @cf/ model.
 */
export const MODEL_UNAVAILABLE_PATTERN = new RegExp(
	`model.?unavailable|${CLOUDFLARE_FREE_MODEL_PATTERN.source}`,
	'i',
);

/**
 * Issue #1896: provider quota / usage-limit / billing exhaustion — a class
 * distinct from a transient blip. It is retryable after a wait AND fallback-
 * eligible (a different configured model may have its own quota). Used ONLY on
 * model-DISPATCH error strings via {@link isTransientProviderError}, never on
 * tool stdout, so `Disk quota exceeded` shell output cannot false-trigger it.
 */
export const QUOTA_ERROR_PATTERN = new RegExp(
	`quota|usage.?limit|insufficient.?(?:quota|credits?)|\\b402\\b|payment.?required|credit.?balance|out of credits|billing.?(?:hard.?)?limit|${CLOUDFLARE_DAILY_QUOTA_PATTERN.source}`,
	'i',
);

/**
 * Issue #2673: deterministic request-SHAPE rejection by a strict provider —
 * the payload itself is invalid for this provider's request contract (the
 * canonical case: a strict single-system provider rejecting a multi-system
 * request). This is NOT transient: retrying the identical payload can never
 * succeed, so it must never match {@link TRANSIENT_MODEL_ERROR_PATTERN} nor
 * enter the generic retry path (AGENTS.md invariant 9: "deterministic
 * provider payload failures are not generic retries"). Kept disjoint from the
 * transient vocabulary by construction and pinned by negative-control tests.
 */
export const REQUEST_SHAPE_REJECTION_PATTERN =
	/\b(?:single|one|only|exactly)[^.]{0,48}?\bsystem\s+messages?\b|\bmultiple\s+system\s+messages?\b|\bsystem\s+messages?\s+(?:are\s+)?not\s+supported\b/i;

/**
 * True when a model-dispatch error is eligible for retry or fallback, including
 * transient failures, quota exhaustion, and unavailable models.
 * Do NOT use this on arbitrary tool output; use `TRANSIENT_MODEL_ERROR_PATTERN`
 * directly there (quota tokens would false-positive on shell stdout).
 */
export function isTransientProviderError(signal: string): boolean {
	if (!signal) return false;
	if (TRANSIENT_MODEL_ERROR_PATTERN.test(signal)) return true;
	if (QUOTA_ERROR_PATTERN.test(signal)) return true;
	if (MODEL_UNAVAILABLE_PATTERN.test(signal)) return true;
	const status = extractStatusCode(signal);
	return status !== null && TRANSIENT_STATUS_CODES.has(status);
}

/**
 * True when the dispatch error specifically indicates quota/usage-limit
 * exhaustion. Used to tag the fallback advisory / telemetry reason as `'quota'`
 * vs a generic transient failure.
 */
export function isQuotaError(signal: string): boolean {
	return signal.length > 0 && QUOTA_ERROR_PATTERN.test(signal);
}

/**
 * True when the error class warrants a STICKY host-global model rewrite on
 * v2 hosts (#3029 review F-002): the applied model persists on the
 * registered agent until restart, so it must fire only for the classes
 * where permanently rerouting the agent matches the v1 sticky fallback
 * semantics — the retired/unavailable-model scenario the fallback chain
 * exists for, and quota exhaustion. A single transient timeout/5xx advances
 * only the per-session fallback selection and must not rewrite the agent.
 */
export function isStickyModelError(signal: string): boolean {
	return MODEL_UNAVAILABLE_PATTERN.test(signal) || isQuotaError(signal);
}

/** These Workers AI failures can advance a fallback, but the current model
 * cannot recover during a same-model retry, even with a rate-limit tag. */
export function isCloudflareFallbackError(signal: string): boolean {
	return (
		CLOUDFLARE_DAILY_QUOTA_PATTERN.test(signal) ||
		CLOUDFLARE_FREE_MODEL_PATTERN.test(signal)
	);
}

export function providerFallbackReason(
	signal: string,
): 'quota' | 'unavailable' | 'transient' {
	if (isQuotaError(signal)) return 'quota';
	if (MODEL_UNAVAILABLE_PATTERN.test(signal)) return 'unavailable';
	return 'transient';
}

/** Network-level transient codes/phrases (provider connection died mid-dispatch). */
const INFRA_NETWORK_PATTERN =
	/\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN)\b|\bconnection[\s_-]+(?:refused|reset|timed[\s_-]?out|timeout|lost)\b|\bnetwork[\s_-]+connection[\s_-]+lost\b|\bbroken[\s_-]+pipe\b|\bdns[\s_-]+(?:resolution[\s_-]+)?fail|\bname[\s_-]+not[\s_-]+resolved\b/i;

/** Server-side overload vocabulary (no numbers; word-bounded). */
const INFRA_OVERLOAD_PATTERN =
	/\boverloaded\b|\btemporarily[\s_-]+unavailable\b|\bservice[\s_-]+unavailable\b|\bbad[\s_-]+gateway\b|\bgateway[\s_-]+time-?out\b/i;

/**
 * An HTTP status in a status-shaped context only: `status: 503`, `HTTP 502`,
 * `statusCode=429`, `"status":529`, a code directly followed by its reason
 * phrase, or `429` beside rate-limit wording. A bare number in prose
 * ("expected 5000 rows", "ruff reported 500 violations") never matches.
 */
const INFRA_STATUS_PATTERN =
	/\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[\s_-]?code)?|code|error)\b["']?\s*[:=]?\s*["']?(?:5\d\d|429)\b|\b(?:5\d\d|429)\s+(?:internal server error|bad gateway|service unavailable|gateway time-?out|too many requests|overloaded)\b|\brate[\s_-]?limit[^.\n]{0,40}\b429\b|\b429\b[^.\n]{0,40}\brate[\s_-]?limit/i;

/**
 * NARROW classifier for the task retry circuit's infrastructure exemption
 * ONLY. True solely for genuinely transient infrastructure (network codes,
 * overload/temporarily-unavailable vocabulary, HTTP 5xx/429 in a
 * status-shaped context). Deliberately FALSE for permanent failures that
 * {@link isTransientProviderError} lumps in for model-fallback purposes:
 * unknown/unavailable models and quota/billing exhaustion can never succeed
 * on a same-model retry, so they must keep consuming the retry budget.
 * Do not use for failover decisions; use {@link isTransientProviderError}.
 */
export function isInfraTransientProviderError(signal: string): boolean {
	if (!signal) return false;
	if (
		MODEL_UNAVAILABLE_PATTERN.test(signal) ||
		/model[\s_-]?not[\s_-]?found/i.test(signal) ||
		QUOTA_ERROR_PATTERN.test(signal) ||
		REQUEST_SHAPE_REJECTION_PATTERN.test(signal)
	) {
		return false;
	}
	return (
		INFRA_NETWORK_PATTERN.test(signal) ||
		INFRA_OVERLOAD_PATTERN.test(signal) ||
		INFRA_STATUS_PATTERN.test(signal)
	);
}

// The v2 adapters call this only after proving the host-owned error channel.
// Bounded provider diagnostics can mention a transient condition alongside a
// permanent authentication or permission failure. That case stays chargeable.
const PERMANENT_HOST_PROVIDER_ERROR =
	/\b(?:401|403|unauthorized|forbidden|authentication|invalid api key|invalid credentials|permission denied|invalid request)\b/i;
const MAX_HOST_PROVIDER_ERROR_CHARS = 4096;

export function isV2HostTransientProviderError(signal: string): boolean {
	return (
		signal.length <= MAX_HOST_PROVIDER_ERROR_CHARS &&
		!PERMANENT_HOST_PROVIDER_ERROR.test(signal) &&
		isInfraTransientProviderError(signal)
	);
}
