import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { GeneralCouncilConfig } from '../../../src/council/general-council-types';
import {
	createWebSearchProvider,
	SearchApiProvider,
	WebSearchConfigError,
	WebSearchError,
} from '../../../src/council/web-search-provider';

interface Call {
	url: string;
	init?: RequestInit;
}

const REAL_FETCH = globalThis.fetch;
const SAVED_ENV = process.env.SEARCHAPI_API_KEY;
const SAVED_SPECSTREAM_ENV = process.env.SPECSTREAM_API_KEY;
const OK = { search_metadata: { status: 'Success' } };
const NO_RESULTS = "Google didn't return any results.";
let calls: Call[];

function stubFetch(make: (url: URL) => Response | Promise<Response>): void {
	globalThis.fetch = (async (
		url: string | URL | Request,
		init?: RequestInit,
	) => {
		calls.push({ url: String(url), init });
		return make(new URL(String(url)));
	}) as unknown as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status });
}

function row(n: number): Record<string, unknown> {
	return {
		position: n,
		title: `Title ${n}`,
		link: `https://example.com/${n}`,
		snippet: `Snippet ${n}`,
	};
}

async function failure(key = 'k'): Promise<WebSearchError> {
	const err = await new SearchApiProvider(key)
		.search('q', 5)
		.catch((e: unknown) => e);
	expect(err).toBeInstanceOf(WebSearchError);
	return err as WebSearchError;
}

beforeEach(() => {
	calls = [];
	delete process.env.SEARCHAPI_API_KEY;
	delete process.env.SPECSTREAM_API_KEY;
});

afterEach(() => {
	globalThis.fetch = REAL_FETCH;
	if (SAVED_ENV === undefined) delete process.env.SEARCHAPI_API_KEY;
	else process.env.SEARCHAPI_API_KEY = SAVED_ENV;
	if (SAVED_SPECSTREAM_ENV === undefined) delete process.env.SPECSTREAM_API_KEY;
	else process.env.SPECSTREAM_API_KEY = SAVED_SPECSTREAM_ENV;
});

describe('SearchApiProvider request shape', () => {
	test('GETs /api/v1/search with engine and q and a Bearer key, never following redirects', async () => {
		stubFetch(() => jsonResponse({ ...OK, organic_results: [] }));
		await new SearchApiProvider('sa-FAKE').search('hello world & more', 7);
		expect(calls).toHaveLength(1);
		const url = new URL(calls[0].url);
		expect(url.origin + url.pathname).toBe(
			'https://www.searchapi.io/api/v1/search',
		);
		expect(Object.fromEntries(url.searchParams)).toEqual({
			engine: 'google',
			q: 'hello world & more',
		});
		expect(calls[0].init?.method).toBe('GET');
		expect(calls[0].init?.body).toBeUndefined();
		expect(calls[0].init?.redirect).toBe('error');
		const headers = calls[0].init?.headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer sa-FAKE');
		expect(headers.Accept).toBe('application/json');
	});

	test('freshness is supported and maps to time_period', async () => {
		const provider = new SearchApiProvider('k');
		expect(provider.supportsFreshness).toBe(true);
		stubFetch(() => jsonResponse({ ...OK, organic_results: [] }));
		for (const freshness of ['day', 'week', 'month', 'year'] as const) {
			await provider.search('q', 1, { freshness });
		}
		expect(
			calls.map((c) => new URL(c.url).searchParams.get('time_period')),
		).toEqual(['last_day', 'last_week', 'last_month', 'last_year']);
	});

	test('two concurrent searches keep their own results', async () => {
		stubFetch(async (url) => {
			const q = url.searchParams.get('q');
			// The first query answers last.
			for (let i = 0; i < (q === 'one' ? 5 : 1); i++) await Promise.resolve();
			return jsonResponse({
				...OK,
				organic_results: [{ ...row(1), title: `For ${q}` }],
			});
		});
		const provider = new SearchApiProvider('k');
		const [one, two] = await Promise.all([
			provider.search('one', 1),
			provider.search('two', 1),
		]);
		expect(one[0]).toMatchObject({ title: 'For one', query: 'one' });
		expect(two[0]).toMatchObject({ title: 'For two', query: 'two' });
	});
});

describe('SearchApiProvider result mapping', () => {
	test('keeps only title, URL and snippet: base64 images never pass through', async () => {
		const image = `data:image/png;base64,${'iVBORw0KGgo'.repeat(50)}`;
		stubFetch(() =>
			jsonResponse({
				...OK,
				knowledge_graph: { image },
				inline_images: [{ thumbnail: image }],
				organic_results: [
					{
						...row(1),
						favicon: image,
						thumbnail: image,
						images: [image],
						sitelinks: { inline: [{ title: 'x', favicon: image }] },
					},
				],
			}),
		);
		const results = await new SearchApiProvider('k').search('q', 5);
		expect(results).toEqual([
			{
				title: 'Title 1',
				url: 'https://example.com/1',
				snippet: 'Snippet 1',
				query: 'q',
			},
		]);
		expect(JSON.stringify(results)).not.toMatch(/data:image|base64/);
	});

	test('cuts to maxResults and keeps the order', async () => {
		stubFetch(() =>
			jsonResponse({ ...OK, organic_results: [1, 2, 3, 4].map(row) }),
		);
		const results = await new SearchApiProvider('k').search('q', 2);
		expect(results.map((r) => r.title)).toEqual(['Title 1', 'Title 2']);
	});

	test('a Google redirect link stays as it came, with the site in the title', async () => {
		const link = 'https://www.google.com/goto?url=CAES_abc-123==';
		const base = { title: 'Post', link, snippet: 's' };
		stubFetch(() =>
			jsonResponse({
				...OK,
				organic_results: [
					{ ...base, domain: 'example.com', source: 'Example' },
					{ ...base, domain: null, source: 'Stack Overflow' },
					base,
					{ ...row(4), domain: 'example.com', source: 'Example' },
				],
			}),
		);
		const results = await new SearchApiProvider('k').search('q', 5);
		expect(results.map((r) => r.title)).toEqual([
			'Post (example.com)',
			'Post (Stack Overflow)',
			'Post',
			'Title 4',
		]);
		expect(results.slice(0, 3).map((r) => r.url)).toEqual([link, link, link]);
	});

	test('skips malformed rows and uses the link when the title is missing', async () => {
		stubFetch(() =>
			jsonResponse({
				...OK,
				organic_results: [
					null,
					'text',
					{ title: 'no link', snippet: 's' },
					{ title: 'bad link', link: 'data:image/png;base64,AA', snippet: 's' },
					{ title: 'no snippet', link: 'https://a.example' },
					{ title: 'empty snippet', link: 'https://b.example', snippet: '' },
					{ link: 'https://c.example', snippet: 'ok' },
				],
			}),
		);
		expect(await new SearchApiProvider('k').search('q', 5)).toEqual([
			{
				title: 'https://c.example',
				url: 'https://c.example',
				snippet: 'ok',
				query: 'q',
			},
		]);
	});
});

describe('SearchApiProvider empty search versus failed search (FB-001)', () => {
	test('a confirmed empty search returns no results despite vendor error text', async () => {
		for (const error of [NO_RESULTS, 'Google did not find matches']) {
			for (const organic_results of [undefined, []]) {
				stubFetch(() => jsonResponse({ ...OK, error, organic_results }));
				expect(await new SearchApiProvider('k').search('q', 5)).toEqual([]);
			}
		}
		for (const body of [{ ...OK, organic_results: [] }, OK]) {
			stubFetch(() => jsonResponse(body));
			expect(await new SearchApiProvider('k').search('q', 5)).toEqual([]);
		}
	});

	test('valid rows win over sentinel-like error text', async () => {
		stubFetch(() =>
			jsonResponse({
				...OK,
				error: NO_RESULTS,
				organic_results: [row(1)],
			}),
		);
		expect(await new SearchApiProvider('k').search('q', 5)).toEqual([
			{
				title: 'Title 1',
				url: 'https://example.com/1',
				snippet: 'Snippet 1',
				query: 'q',
			},
		]);
	});

	test('a 200 reply that reports a failure throws, even when it has rows', async () => {
		for (const body of [
			{ search_metadata: { status: 'Error' }, organic_results: [row(1)] },
			{ search_metadata: { status: 'Processing' }, error: NO_RESULTS },
			{ search_metadata: { status: 'Failed' }, organic_results: [] },
			{ search_metadata: {}, organic_results: [] },
			{ error: NO_RESULTS },
			{},
			[],
			null,
		]) {
			stubFetch(() => jsonResponse(body));
			expect((await failure()).message).toBe(
				'SearchApi did not complete the search (HTTP 200) for query "q"',
			);
		}
	});

	test('results in a shape that cannot be read throw instead of looking empty', async () => {
		for (const organic_results of [[{ name: 'x' }], 'text', {}]) {
			stubFetch(() => jsonResponse({ ...OK, organic_results }));
			expect((await failure()).message).toBe(
				'SearchApi returned no usable results (HTTP 200) for query "q"',
			);
		}
	});
});

describe('SearchApiProvider errors', () => {
	test('HTTP errors carry the status, never the key or the reply', async () => {
		for (const status of [400, 401, 429, 503]) {
			stubFetch(() => jsonResponse({ error: 'reply for sa-SECRET' }, status));
			expect((await failure('sa-SECRET')).message).toBe(
				`SearchApi HTTP ${status} for query "q"${status === 401 ? ' (check SEARCHAPI_API_KEY)' : ''}`,
			);
		}
	});

	test('a non-JSON body, a refused redirect and a network failure are told apart', async () => {
		stubFetch(() => new Response('<html>', { status: 200 }));
		expect((await failure()).message).toBe(
			'SearchApi returned non-JSON response',
		);
		for (const [cause, message] of [
			[
				new TypeError('fetch failed: redirect mode is set to error'),
				'SearchApi request was redirected (refused)',
			],
			[new Error('ECONNREFUSED'), 'SearchApi network error for query "q"'],
		] as const) {
			stubFetch(() => {
				throw cause;
			});
			const err = await failure();
			expect(err.message).toBe(message);
			expect(err.cause).toBe(cause);
		}
	});
});

describe('createWebSearchProvider with searchProvider "searchapi"', () => {
	const base: GeneralCouncilConfig = {
		enabled: true,
		searchProvider: 'searchapi',
		members: [],
		presets: {},
		deliberate: true,
		moderator: false,
		maxSourcesPerMember: 5,
	};

	test('a missing or blank SEARCHAPI_API_KEY is a config error, even with a shared key', () => {
		for (const value of [undefined, '', '   ']) {
			if (value !== undefined) process.env.SEARCHAPI_API_KEY = value;
			const create = () =>
				createWebSearchProvider({ ...base, searchApiKey: 'tvly-FAKE' });
			expect(create).toThrow(WebSearchConfigError);
			expect(create).toThrow(/Export SEARCHAPI_API_KEY/);
		}
	});

	test('SearchApi rejects a key that cannot be sent in a header without quoting it', () => {
		for (const key of [
			'sa-SEC\nRET',
			'sa-SEC RET',
			'sa-SECRÉT',
			'“sa-SECRET”',
		]) {
			process.env.SEARCHAPI_API_KEY = key;
			let error: unknown;
			try {
				createWebSearchProvider(base);
			} catch (err) {
				error = err;
			}
			expect(error).toBeInstanceOf(WebSearchConfigError);
			expect((error as Error).message).toContain('not valid in an HTTP header');
			expect((error as Error).message).not.toContain('SEC');
		}
	});

	test('SpecStream rejects a key that cannot be sent in a header (FB-009)', () => {
		const specstreamBase: GeneralCouncilConfig = {
			...base,
			searchProvider: 'specstream',
		};
		// Trim contract: a padded but otherwise valid key must be accepted.
		process.env.SPECSTREAM_API_KEY = '  ss-FAKE  ';
		expect(() => createWebSearchProvider(specstreamBase)).not.toThrow();
		// Guard contract: an invalid internal character must be rejected,
		// even though surrounding whitespace is normalized away.
		process.env.SPECSTREAM_API_KEY = 'ss-FAKE\nKEY';
		expect(() => createWebSearchProvider(specstreamBase)).toThrow(
			/SPECSTREAM_API_KEY contains characters that are not valid in an HTTP header/,
		);
	});

	test('sends the trimmed SEARCHAPI_API_KEY and never the shared searchApiKey', async () => {
		process.env.SEARCHAPI_API_KEY = '  sa-FAKE\n';
		stubFetch(() => jsonResponse({ ...OK, organic_results: [] }));
		const provider = createWebSearchProvider({
			...base,
			searchApiKey: 'tvly-FAKE',
		});
		expect(provider).toBeInstanceOf(SearchApiProvider);
		await provider.search('q', 2);
		const headers = calls[0].init?.headers as Record<string, string>;
		expect(headers.Authorization).toBe('Bearer sa-FAKE');
		expect(JSON.stringify(calls[0])).not.toContain('tvly-FAKE');
	});
});
