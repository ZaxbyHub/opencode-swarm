import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import http from 'node:http';
import {
	BraveProvider,
	KeenableProvider,
	SEARCH_TIMEOUT_MS,
	SEARCHAPI_TIMEOUT_MS,
	SearchApiProvider,
	SpecStreamProvider,
	TavilyProvider,
	WebSearchError,
} from '../../../src/council/web-search-provider';

/**
 * Issue #2476 AC6: both provider fetches must carry a bounded abortable
 * signal so a provider that accepts the connection but never responds
 * rejects with a typed WebSearchError instead of hanging the council pass.
 */
type HangServer = http.Server & { __closeCompleted?: boolean };

/**
 * Shared hang-server teardown (FB-008): force-disconnect in-flight sockets,
 * then await close. The FB-008 regression test below invokes THIS function,
 * so removing either operation breaks both afterAll and that test. The
 * __closeCompleted marker makes awaited completion observable: dropping the
 * await returns before the close callback fires and the marker stays unset.
 */
async function closeHangServer(server: HangServer): Promise<void> {
	server.closeAllConnections();
	await new Promise<void>((resolve) =>
		server.close(() => {
			server.__closeCompleted = true;
			resolve();
		}),
	);
}

describe('web-search provider fetch timeout (#2476 AC6)', () => {
	let server: HangServer;
	let port: number;
	const realFetch = globalThis.fetch;

	beforeAll(async () => {
		server = http.createServer(() => {
			// Never respond: headers, body, nothing.
		});
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', resolve),
		);
		port = (server.address() as { port: number }).port;
		globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
			realFetch(`http://127.0.0.1:${port}/hang`, init)) as typeof fetch;
	});

	afterAll(async () => {
		globalThis.fetch = realFetch;
		await closeHangServer(server);
	});

	// Per-test budget 9s: SEARCH_TIMEOUT_MS is 6s, so the abort must land
	// between bun's 5s default budget and 9s (a per-test budget overrides CI's
	// --timeout 120000). The message assertions pin the deadline; removing the
	// abort signal alone is caught only where a test asserts it was aborted.
	test('TavilyProvider rejects with WebSearchError within 8s', async () => {
		const provider = new TavilyProvider('test-key');
		const startedAt = performance.now();
		// PRR-008: the deadline miss itself is surfaced (message says "timed
		// out"), not wrapped as a generic "network error".
		await expect(provider.search('query', 1)).rejects.toThrow(
			new RegExp(`Tavily search timed out after ${SEARCH_TIMEOUT_MS}ms`),
		);
		expect(performance.now() - startedAt).toBeLessThan(8_000);
	}, 9_000);

	test('BraveProvider rejects with WebSearchError within 8s', async () => {
		const provider = new BraveProvider('test-key');
		const startedAt = performance.now();
		await expect(provider.search('query', 1)).rejects.toThrow(
			new RegExp(`Brave search timed out after ${SEARCH_TIMEOUT_MS}ms`),
		);
		expect(performance.now() - startedAt).toBeLessThan(8_000);
	}, 9_000);

	test('KeenableProvider rejects within 8s and aborts the fetch signal', async () => {
		const signals: AbortSignal[] = [];
		const hangingFetch = globalThis.fetch;
		globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
			if (init?.signal) signals.push(init.signal);
			return hangingFetch(url, init);
		}) as typeof fetch;
		try {
			const provider = new KeenableProvider();
			const startedAt = performance.now();
			await expect(provider.search('query', 1)).rejects.toThrow(
				new RegExp(`Keenable search timed out after ${SEARCH_TIMEOUT_MS}ms`),
			);
			expect(performance.now() - startedAt).toBeLessThan(8_000);
			expect(signals).toHaveLength(1);
			expect(signals[0].aborted).toBe(true);
		} finally {
			globalThis.fetch = hangingFetch;
		}
	}, 9_000);

	test('SpecStreamProvider rejects within 8s and aborts the fetch signal', async () => {
		const signals: AbortSignal[] = [];
		const hangingFetch = globalThis.fetch;
		globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
			if (init?.signal) signals.push(init.signal);
			return hangingFetch(url, init);
		}) as typeof fetch;
		try {
			const provider = new SpecStreamProvider('test-key');
			const startedAt = performance.now();
			await expect(provider.search('query', 1)).rejects.toThrow(
				new RegExp(`SpecStream search timed out after ${SEARCH_TIMEOUT_MS}ms`),
			);
			expect(performance.now() - startedAt).toBeLessThan(8_000);
			expect(signals).toHaveLength(1);
			expect(signals[0].aborted).toBe(true);
		} finally {
			globalThis.fetch = hangingFetch;
		}
	}, 9_000);

	test('SpecStreamProvider bounds a body that stalls after headers', async () => {
		const stallServer = http.createServer((_req, res) => {
			// Send status and headers plus the start of a body, then never finish.
			res.writeHead(200, { 'content-type': 'application/json' });
			res.write('{"data":{"sources":[');
		});
		await new Promise<void>((resolve) =>
			stallServer.listen(0, '127.0.0.1', resolve),
		);
		const stallPort = (stallServer.address() as { port: number }).port;
		const priorFetch = globalThis.fetch;
		globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
			realFetch(`http://127.0.0.1:${stallPort}/stall`, init)) as typeof fetch;
		try {
			const provider = new SpecStreamProvider('test-key');
			const startedAt = performance.now();
			await expect(provider.search('query', 1)).rejects.toThrow(
				new RegExp(`SpecStream search timed out after ${SEARCH_TIMEOUT_MS}ms`),
			);
			expect(performance.now() - startedAt).toBeLessThan(8_000);
		} finally {
			globalThis.fetch = priorFetch;
			stallServer.closeAllConnections();
			await new Promise<void>((resolve) => stallServer.close(() => resolve()));
		}
	}, 9_000);

	test('SearchApiProvider bounds a body that stalls after headers and aborts the fetch', async () => {
		// SearchApi has its own 15s deadline, so this budget is longer than the others.
		const stallServer = http.createServer((_req, res) => {
			// Send status and headers plus the start of a body, then never finish.
			res.writeHead(200, { 'content-type': 'application/json' });
			res.write('{"organic_results":[');
		});
		await new Promise<void>((resolve) =>
			stallServer.listen(0, '127.0.0.1', resolve),
		);
		const stallPort = (stallServer.address() as { port: number }).port;
		const priorFetch = globalThis.fetch;
		let signal: AbortSignal | null | undefined;
		globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
			signal = init?.signal;
			return realFetch(`http://127.0.0.1:${stallPort}/stall`, init);
		}) as typeof fetch;
		try {
			const provider = new SearchApiProvider('test-key');
			const startedAt = performance.now();
			await expect(provider.search('query', 1)).rejects.toThrow(
				new RegExp(
					`SearchApi search timed out after ${SEARCHAPI_TIMEOUT_MS}ms`,
				),
			);
			expect(performance.now() - startedAt).toBeLessThan(17_000);
			expect(signal?.aborted).toBe(true);
		} finally {
			globalThis.fetch = priorFetch;
			stallServer.closeAllConnections();
			await new Promise<void>((resolve) => stallServer.close(() => resolve()));
		}
	}, 18_000);

	test('a fast successful response still parses normally', async () => {
		// Restore real fetch routed to a server that answers instantly, to
		// prove the signal does not abort healthy requests.
		const fast = http.createServer((req, res) => {
			res.writeHead(200, { 'Content-Type': 'application/json' });
			res.end(JSON.stringify({ results: [] }));
		});
		await new Promise<void>((resolve) => fast.listen(0, '127.0.0.1', resolve));
		const fastPort = (fast.address() as { port: number }).port;
		globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
			realFetch(`http://127.0.0.1:${fastPort}/ok`, init)) as typeof fetch;
		try {
			const provider = new TavilyProvider('test-key');
			const results = await provider.search('query', 1);
			expect(results).toEqual([]);
		} finally {
			globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) =>
				realFetch(`http://127.0.0.1:${port}/hang`, init)) as typeof fetch;
			fast.close();
		}
	});

	test('hang-server teardown closes in-flight connections before awaiting close (FB-008)', async () => {
		// Discriminates the SHARED teardown helper (closeHangServer, also used
		// by afterAll): with a request still in flight, bare close() does NOT
		// complete, so removing closeAllConnections or the awaited close from
		// the helper makes this assertion fail (NOT-CLOSED-WITHIN-800ms).
		const hang: HangServer = http.createServer(() => {
			// Never respond: headers, body, nothing.
		});
		await new Promise<void>((resolve) => hang.listen(0, '127.0.0.1', resolve));
		const hangPort = (hang.address() as { port: number }).port;
		// Observe the request INSIDE the server handler before tearing down:
		// the teardown below then provably runs against an active connection,
		// not a request that never arrived.
		let requestSeen = false;
		const requestObserved = new Promise<void>((resolve) => {
			hang.once('request', () => {
				requestSeen = true;
				resolve();
			});
		});
		const inFlight = realFetch(`http://127.0.0.1:${hangPort}/hang`);
		// The in-flight request is destroyed at teardown below; swallow its
		// expected ECONNRESET so it is not reported as an unhandled error.
		inFlight.catch(() => {});
		await Promise.race([
			requestObserved,
			new Promise<void>((resolve) => setTimeout(resolve, 2000)),
		]);
		try {
			// Inside the cleanup-protected region: a request-observation
			// failure still reaches the bounded teardown in `finally`.
			expect(requestSeen).toBe(true);
			const outcome = await Promise.race([
				closeHangServer(hang).then(() => 'CLOSED'),
				new Promise<string>((resolve) =>
					setTimeout(() => resolve('NOT-CLOSED-WITHIN-800ms'), 800),
				),
			]);
			expect(outcome).toBe('CLOSED');
			// Awaited-completion marker: dropping the helper's await returns
			// before the close callback fires, leaving this marker unset.
			expect(hang.__closeCompleted).toBe(true);
		} finally {
			// The in-flight request is aborted by the teardown below; its
			// expected ECONNRESET rejection was already caught at creation.
			await closeHangServer(hang);
		}
	}, 9_000);
});
