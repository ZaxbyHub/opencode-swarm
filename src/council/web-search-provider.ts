/**
 * Web search provider abstraction for the General Council Mode.
 *
 * Five concrete providers (Tavily, Brave, Keenable, SpecStream, SearchApi) plus a
 * factory that selects one based on `GeneralCouncilConfig.searchProvider`. Pure HTTP
 * layer — no tool wiring or prompt rendering. Uses the native `fetch` API
 * (Bun-compatible); no external HTTP libraries. Keenable is opt-in and
 * works without a key. SpecStream is opt-in and needs SPECSTREAM_API_KEY.
 * SearchApi is opt-in and needs SEARCHAPI_API_KEY.
 *
 * Errors are surfaced as typed exceptions:
 *   - WebSearchConfigError — missing API key (factory)
 *   - WebSearchError       — HTTP failure (4xx/5xx, network, timeout)
 * Malformed but successful responses produce an empty result array, never throw.
 * SearchApi is the exception: it can report a failed search inside a 200 reply,
 * so a reply that is neither results nor a confirmed empty search throws.
 */

import { withTimeoutSignal } from '../utils/timeout.js';
import type {
	GeneralCouncilConfig,
	WebSearchResult,
} from './general-council-types.js';
import type { SearchFreshness } from './search-query-policy.js';

export class WebSearchError extends Error {
	constructor(
		message: string,
		readonly cause?: unknown,
	) {
		super(message);
		this.name = 'WebSearchError';
	}
}

export class WebSearchConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'WebSearchConfigError';
	}
}

export interface WebSearchProvider {
	/**
	 * Whether the provider honors `WebSearchOptions.freshness`. Undefined means
	 * supported (Tavily, Brave); `false` means the provider sends no time-range
	 * filter, so callers must not report freshness as applied.
	 */
	readonly supportsFreshness?: boolean;
	search(
		query: string,
		maxResults: number,
		options?: WebSearchOptions,
	): Promise<WebSearchResult[]>;
}

export interface WebSearchOptions {
	freshness?: SearchFreshness;
}

interface TavilyResponse {
	results?: Array<{
		title?: string;
		url?: string;
		content?: string;
	}>;
}

interface BraveResponse {
	web?: {
		results?: Array<{
			title?: string;
			url?: string;
			description?: string;
		}>;
	};
}

/**
 * Bounded, abortable deadline for every provider fetch (issue #2476 AC6).
 * A provider that accepts the connection but never responds must turn into a
 * typed `WebSearchError` here, not an indefinitely pending council pass.
 * AbortSignal.timeout is available on every supported runtime (Bun >= 1.3,
 * Node >= 17.3; this repo pins Node >= 22.13).
 */
const SEARCH_TIMEOUT_MS = 6_000;
/** A live Google search through SearchApi can take longer than 6 s. */
const SEARCHAPI_TIMEOUT_MS = 15_000;

export class TavilyProvider implements WebSearchProvider {
	constructor(private readonly apiKey: string) {}

	async search(
		query: string,
		maxResults: number,
		options: WebSearchOptions = {},
	): Promise<WebSearchResult[]> {
		const requestBody: Record<string, unknown> = {
			api_key: this.apiKey,
			query,
			max_results: maxResults,
			search_depth: 'advanced',
		};
		if (options.freshness) {
			requestBody.time_range = options.freshness;
		}

		let response: Response;
		// #2476 AC6: bounded abortable fetch. withTimeoutSignal (the
		// repo-sanctioned native-timeout replacement, #1964/#2103) trips a
		// manual AbortController at the deadline and races the operation.
		const timeoutError = new WebSearchError(
			`Tavily search timed out after ${SEARCH_TIMEOUT_MS}ms`,
		);
		try {
			response = await withTimeoutSignal(
				(signal) =>
					fetch('https://api.tavily.com/search', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify(requestBody),
						signal,
					}),
				SEARCH_TIMEOUT_MS,
				timeoutError,
			);
		} catch (err) {
			// PRR-008: surface the deadline miss itself, not a "network error"
			// wrapper that mislabels it for consumers printing err.message.
			if (err === timeoutError) throw err;
			throw new WebSearchError(
				`Tavily network error for query "${query}"`,
				err,
			);
		}

		if (!response.ok) {
			throw new WebSearchError(
				`Tavily HTTP ${response.status} for query "${query}"`,
			);
		}

		let body: unknown;
		try {
			body = await response.json();
		} catch (err) {
			throw new WebSearchError('Tavily returned non-JSON response', err);
		}

		const results = (body as TavilyResponse | null)?.results;
		if (!Array.isArray(results)) {
			// Malformed but successful response — return empty rather than throw
			return [];
		}

		return results
			.filter(
				(r): r is { title: string; url: string; content: string } =>
					typeof r?.title === 'string' &&
					typeof r?.url === 'string' &&
					typeof r?.content === 'string',
			)
			.map((r) => ({
				title: r.title,
				url: r.url,
				snippet: r.content,
				query,
			}));
	}
}

export class BraveProvider implements WebSearchProvider {
	constructor(private readonly apiKey: string) {}

	async search(
		query: string,
		maxResults: number,
		options: WebSearchOptions = {},
	): Promise<WebSearchResult[]> {
		const url = new URL('https://api.search.brave.com/res/v1/web/search');
		url.searchParams.set('q', query);
		url.searchParams.set('count', String(maxResults));
		const freshness = toBraveFreshness(options.freshness);
		if (freshness) {
			url.searchParams.set('freshness', freshness);
		}

		let response: Response;
		// #2476 AC6 — same sanctioned timeout wrapper as Tavily above.
		const braveTimeoutError = new WebSearchError(
			`Brave search timed out after ${SEARCH_TIMEOUT_MS}ms`,
		);
		try {
			response = await withTimeoutSignal(
				(signal) =>
					fetch(url.toString(), {
						method: 'GET',
						headers: {
							'X-Subscription-Token': this.apiKey,
							Accept: 'application/json',
						},
						signal,
					}),
				SEARCH_TIMEOUT_MS,
				braveTimeoutError,
			);
		} catch (err) {
			if (err === braveTimeoutError) throw err;
			throw new WebSearchError(`Brave network error for query "${query}"`, err);
		}

		if (!response.ok) {
			throw new WebSearchError(
				`Brave HTTP ${response.status} for query "${query}"`,
			);
		}

		let body: unknown;
		try {
			body = await response.json();
		} catch (err) {
			throw new WebSearchError('Brave returned non-JSON response', err);
		}

		const results = (body as BraveResponse | null)?.web?.results;
		if (!Array.isArray(results)) {
			return [];
		}

		return results
			.filter(
				(r): r is { title: string; url: string; description: string } =>
					typeof r?.title === 'string' &&
					typeof r?.url === 'string' &&
					typeof r?.description === 'string',
			)
			.map((r) => ({
				title: r.title,
				url: r.url,
				snippet: r.description,
				query,
			}));
	}
}

function toBraveFreshness(freshness?: SearchFreshness): string | undefined {
	switch (freshness) {
		case 'day':
			return 'pd';
		case 'week':
			return 'pw';
		case 'month':
			return 'pm';
		case 'year':
			return 'py';
		default:
			return undefined;
	}
}

interface KeenableResponse {
	results?: Array<{
		title?: string;
		url?: string;
		snippet?: string;
		description?: string;
	}>;
}

export class KeenableProvider implements WebSearchProvider {
	readonly supportsFreshness = false;

	constructor(private readonly apiKey?: string) {}

	async search(
		query: string,
		maxResults: number,
		_options: WebSearchOptions = {},
	): Promise<WebSearchResult[]> {
		const keyed = typeof this.apiKey === 'string' && this.apiKey.length > 0;
		const url = keyed
			? 'https://api.keenable.ai/v1/search'
			: 'https://api.keenable.ai/v1/search/public';
		const headers: Record<string, string> = {
			Accept: 'application/json',
			'Content-Type': 'application/json',
			'X-Keenable-Title': 'opencode-swarm',
		};
		if (keyed) headers['X-API-Key'] = this.apiKey as string;

		let response: Response;
		const timeoutError = new WebSearchError(
			`Keenable search timed out after ${SEARCH_TIMEOUT_MS}ms`,
		);
		try {
			response = await withTimeoutSignal(
				(signal) =>
					fetch(url, {
						method: 'POST',
						headers,
						body: JSON.stringify({ query, max_results: maxResults }),
						signal,
						redirect: 'error',
					}),
				SEARCH_TIMEOUT_MS,
				timeoutError,
			);
		} catch (err) {
			if (err === timeoutError) throw err;
			if (
				err instanceof Error &&
				((err as { code?: unknown }).code === 'UnexpectedRedirect' ||
					/redirect/i.test(err.message))
			) {
				throw new WebSearchError(
					'Keenable request was redirected (refused)',
					err,
				);
			}
			throw new WebSearchError(
				`Keenable network error for query "${query}"`,
				err,
			);
		}

		if (!response.ok) {
			throw new WebSearchError(
				`Keenable HTTP ${response.status} for query "${query}"`,
			);
		}

		let body: unknown;
		try {
			body = await response.json();
		} catch (err) {
			throw new WebSearchError('Keenable returned non-JSON response', err);
		}

		const results = (body as KeenableResponse | null)?.results;
		if (!Array.isArray(results)) {
			return [];
		}

		const mapped: WebSearchResult[] = [];
		for (const r of results) {
			if (typeof r?.title !== 'string' || typeof r?.url !== 'string') continue;
			const snippet =
				(typeof r.snippet === 'string' && r.snippet) ||
				(typeof r.description === 'string' && r.description) ||
				'';
			// Parity with Tavily/Brave: results without a snippet are dropped.
			if (snippet === '') continue;
			mapped.push({ title: r.title, url: r.url, snippet, query });
		}
		return mapped;
	}
}

interface SpecStreamResponse {
	data?: {
		sources?: Array<{
			title?: string;
			url?: string;
			snippet?: string;
		}>;
	};
}

/**
 * SpecStream Search API (`GET /v1/web-search`). Results are the ranked
 * `data.sources`; `data.answer`, which the API adds for some factual
 * questions, is not mapped so every provider returns the same shape.
 */
export class SpecStreamProvider implements WebSearchProvider {
	readonly supportsFreshness = false;

	constructor(private readonly apiKey: string) {}

	async search(
		query: string,
		maxResults: number,
		_options: WebSearchOptions = {},
	): Promise<WebSearchResult[]> {
		const url = new URL('https://api.specstream.ai/v1/web-search');
		url.searchParams.set('q', query);
		url.searchParams.set('num', String(maxResults));

		const timeoutError = new WebSearchError(
			`SpecStream search timed out after ${SEARCH_TIMEOUT_MS}ms`,
		);
		type Outcome =
			| { kind: 'http'; status: number }
			| { kind: 'json-error'; error: unknown }
			| { kind: 'ok'; body: unknown };
		let outcome: Outcome;
		try {
			// The body is read inside the deadline: withTimeoutSignal stops its timer
			// once the awaited operation settles, so a server that sends headers and
			// then stalls the body must not be able to outlive it.
			outcome = await withTimeoutSignal<Outcome>(
				async (signal) => {
					const res = await fetch(url.toString(), {
						method: 'GET',
						headers: {
							Authorization: `Bearer ${this.apiKey}`,
							Accept: 'application/json',
						},
						signal,
						// The Authorization header must never follow a redirect off
						// api.specstream.ai (same policy as Keenable).
						redirect: 'error',
					});
					if (!res.ok) return { kind: 'http', status: res.status };
					try {
						return { kind: 'ok', body: await res.json() };
					} catch (error) {
						return { kind: 'json-error', error };
					}
				},
				SEARCH_TIMEOUT_MS,
				timeoutError,
			);
		} catch (err) {
			if (err === timeoutError) throw err;
			if (
				err instanceof Error &&
				((err as { code?: unknown }).code === 'UnexpectedRedirect' ||
					/redirect/i.test(err.message))
			) {
				throw new WebSearchError(
					'SpecStream request was redirected (refused)',
					err,
				);
			}
			throw new WebSearchError(
				`SpecStream network error for query "${query}"`,
				err,
			);
		}

		if (outcome.kind === 'http') {
			throw new WebSearchError(
				`SpecStream HTTP ${outcome.status} for query "${query}"`,
			);
		}
		if (outcome.kind === 'json-error') {
			throw new WebSearchError(
				'SpecStream returned non-JSON response',
				outcome.error,
			);
		}
		const body = outcome.body;

		const sources = (body as SpecStreamResponse | null)?.data?.sources;
		if (!Array.isArray(sources)) {
			return [];
		}

		const mapped: WebSearchResult[] = [];
		for (const s of sources) {
			if (typeof s?.title !== 'string' || typeof s?.url !== 'string') continue;
			// Parity with Tavily/Brave/Keenable: results without a snippet are dropped.
			if (typeof s.snippet !== 'string' || s.snippet === '') continue;
			mapped.push({ title: s.title, url: s.url, snippet: s.snippet, query });
		}
		return mapped;
	}
}

interface SearchApiRow {
	title?: unknown;
	link?: unknown;
	snippet?: unknown;
	domain?: unknown;
	source?: unknown;
}

interface SearchApiResponse {
	search_metadata?: { status?: unknown };
	error?: unknown;
	organic_results?: unknown;
}

/** The `error` text SearchApi sends when Google found nothing for the query. */
const SEARCHAPI_NO_RESULTS = "Google didn't return any results.";

/**
 * SearchApi Google Search API (`GET /api/v1/search?engine=google`). Results are
 * built field by field from `organic_results`: rows also carry inline base64
 * images (`favicon`, `thumbnail`), which must never reach a prompt.
 */
export class SearchApiProvider implements WebSearchProvider {
	readonly supportsFreshness = true;

	constructor(private readonly apiKey: string) {}

	async search(
		query: string,
		maxResults: number,
		options: WebSearchOptions = {},
	): Promise<WebSearchResult[]> {
		const url = new URL('https://www.searchapi.io/api/v1/search');
		url.searchParams.set('engine', 'google');
		url.searchParams.set('q', query);
		if (options.freshness) {
			// day | week | month | year -> last_day | last_week | last_month | last_year
			url.searchParams.set('time_period', `last_${options.freshness}`);
		}

		const timeoutError = new WebSearchError(
			`SearchApi search timed out after ${SEARCHAPI_TIMEOUT_MS}ms`,
		);
		type Outcome =
			| { kind: 'http'; status: number }
			| { kind: 'json-error'; error: unknown }
			| { kind: 'ok'; status: number; body: unknown };
		let outcome: Outcome;
		try {
			// The body is read inside the deadline, as for SpecStream above.
			outcome = await withTimeoutSignal<Outcome>(
				async (signal) => {
					const res = await fetch(url.toString(), {
						method: 'GET',
						headers: {
							Authorization: `Bearer ${this.apiKey}`,
							Accept: 'application/json',
						},
						signal,
						// The Authorization header must never follow a redirect off
						// www.searchapi.io (same policy as Keenable and SpecStream).
						redirect: 'error',
					});
					if (!res.ok) return { kind: 'http', status: res.status };
					try {
						return { kind: 'ok', status: res.status, body: await res.json() };
					} catch (error) {
						return { kind: 'json-error', error };
					}
				},
				SEARCHAPI_TIMEOUT_MS,
				timeoutError,
			);
		} catch (err) {
			if (err === timeoutError) throw err;
			if (
				err instanceof Error &&
				((err as { code?: unknown }).code === 'UnexpectedRedirect' ||
					/redirect/i.test(err.message))
			) {
				throw new WebSearchError(
					'SearchApi request was redirected (refused)',
					err,
				);
			}
			throw new WebSearchError(
				`SearchApi network error for query "${query}"`,
				err,
			);
		}

		if (outcome.kind === 'http') {
			const hint = outcome.status === 401 ? ' (check SEARCHAPI_API_KEY)' : '';
			throw new WebSearchError(
				`SearchApi HTTP ${outcome.status} for query "${query}"${hint}`,
			);
		}
		if (outcome.kind === 'json-error') {
			throw new WebSearchError(
				'SearchApi returned non-JSON response',
				outcome.error,
			);
		}

		const body = outcome.body as SearchApiResponse | null;
		const rows = body?.organic_results;
		const succeeded = body?.search_metadata?.status === 'Success';
		const reportedError = body?.error ?? undefined;
		// `error` is checked before the rows: a failed search must not be reported
		// as an empty one, or the council would treat it as "nothing was found".
		if (
			!succeeded ||
			(reportedError !== undefined && reportedError !== SEARCHAPI_NO_RESULTS)
		) {
			throw new WebSearchError(
				`SearchApi did not complete the search (HTTP ${outcome.status}) for query "${query}"`,
			);
		}
		if (reportedError !== undefined || rows === undefined || rows === null) {
			return [];
		}

		const mapped: WebSearchResult[] = [];
		if (Array.isArray(rows)) {
			for (const row of rows as Array<SearchApiRow | null>) {
				const result = toSearchApiResult(row, query);
				if (result) mapped.push(result);
			}
			if (rows.length === 0) return [];
		}
		if (mapped.length === 0) {
			throw new WebSearchError(
				`SearchApi returned no usable results (HTTP ${outcome.status}) for query "${query}"`,
			);
		}
		// The request has no result-count parameter, so the cap is applied here.
		return mapped.slice(0, maxResults);
	}
}

function toSearchApiResult(
	row: SearchApiRow | null,
	query: string,
): WebSearchResult | undefined {
	const link = row?.link;
	if (typeof link !== 'string' || !/^https?:\/\//i.test(link)) return undefined;
	// Parity with the other providers: results without a snippet are dropped.
	if (typeof row?.snippet !== 'string' || row.snippet === '') return undefined;
	const title =
		typeof row.title === 'string' && row.title !== '' ? row.title : link;
	return {
		title: withSiteForRedirect(title, link, row),
		url: link,
		snippet: row.snippet,
		query,
	};
}

/**
 * Google sometimes returns `https://www.google.com/goto?url=...` instead of the
 * page URL. The link is kept as it came, and the site goes in the title so the
 * source can still be recognized.
 */
function withSiteForRedirect(
	title: string,
	link: string,
	row: SearchApiRow,
): string {
	if (!/^https?:\/\/(www\.)?google\.com\/goto\?/i.test(link)) return title;
	const site = [row.domain, row.source].find(
		(value): value is string => typeof value === 'string' && value !== '',
	);
	return site ? `${title} (${site})` : title;
}

/**
 * Resolve the API key from config first, then env var fallback (Tavily and
 * Brave). Keenable, SpecStream and SearchApi are env-only (see below). Returns
 * undefined if no key is set so callers can decide how to surface that.
 */
function resolveApiKey(
	provider: 'tavily' | 'brave' | 'keenable' | 'specstream' | 'searchapi',
	configKey?: string,
): string | undefined {
	// Credential scoping: `council.general.searchApiKey` is a single shared
	// field, so a key a user set for Tavily/Brave must never be forwarded to
	// Keenable (e.g. when a project config only flips searchProvider). Keenable
	// reads KEENABLE_API_KEY only; blank/whitespace means keyless.
	if (provider === 'keenable') {
		const fromEnv = process.env.KEENABLE_API_KEY?.trim();
		return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
	}
	// SpecStream follows the same scoping as Keenable (#3762): its key comes
	// only from SPECSTREAM_API_KEY, so a Tavily/Brave searchApiKey is never
	// sent to it as a Bearer token.
	if (provider === 'specstream') {
		const fromEnv = process.env.SPECSTREAM_API_KEY?.trim();
		return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
	}
	// SearchApi too: its key comes only from SEARCHAPI_API_KEY.
	if (provider === 'searchapi') {
		const fromEnv = process.env.SEARCHAPI_API_KEY?.trim();
		return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
	}
	if (configKey && configKey.length > 0) {
		return configKey;
	}
	const envName =
		provider === 'tavily' ? 'TAVILY_API_KEY' : 'BRAVE_SEARCH_API_KEY';
	const fromEnv = process.env[envName];
	return fromEnv && fromEnv.length > 0 ? fromEnv : undefined;
}

export function createWebSearchProvider(
	config: GeneralCouncilConfig,
): WebSearchProvider {
	if (config.searchProvider === 'keenable') {
		return new KeenableProvider(resolveApiKey('keenable'));
	}
	if (config.searchProvider === 'specstream') {
		const key = resolveApiKey('specstream');
		if (!key) {
			throw new WebSearchConfigError(
				'No API key for search provider "specstream". Export SPECSTREAM_API_KEY ' +
					'(council.general.searchApiKey is not used for SpecStream). Keys: https://specstream.ai/workspace/keys',
			);
		}
		return new SpecStreamProvider(key);
	}
	if (config.searchProvider === 'searchapi') {
		const key = resolveApiKey('searchapi');
		if (!key) {
			throw new WebSearchConfigError(
				'No API key for search provider "searchapi". Export SEARCHAPI_API_KEY ' +
					'(council.general.searchApiKey is not used for SearchApi). Docs: https://www.searchapi.io/docs/google',
			);
		}
		// fetch rejects such a header value with an error that can quote it.
		if (!/^[\x21-\x7e]+$/.test(key)) {
			throw new WebSearchConfigError(
				'SEARCHAPI_API_KEY contains characters that are not valid in an HTTP header. Export the key again without spaces, line breaks or quotes from another alphabet.',
			);
		}
		return new SearchApiProvider(key);
	}
	const apiKey = resolveApiKey(config.searchProvider, config.searchApiKey);
	if (!apiKey) {
		const envName =
			config.searchProvider === 'tavily'
				? 'TAVILY_API_KEY'
				: 'BRAVE_SEARCH_API_KEY';
		throw new WebSearchConfigError(
			`No API key for search provider "${config.searchProvider}". Set ` +
				`council.general.searchApiKey in the resolved config (global ~/.config/opencode/opencode-swarm.json, project .opencode/opencode-swarm.json override) or export ${envName}.`,
		);
	}
	switch (config.searchProvider) {
		case 'tavily':
			return new TavilyProvider(apiKey);
		case 'brave':
			return new BraveProvider(apiKey);
	}
}
