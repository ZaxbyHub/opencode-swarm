/**
 * SearchApi through the real web_search tool: config file, factory, provider,
 * evidence cache and threat scan, with only `fetch` stubbed.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { web_search } from '../../../src/tools/web-search';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const REAL_FETCH = globalThis.fetch;
const SAVED_ENV = process.env.SEARCHAPI_API_KEY;
const IMAGE = `data:image/png;base64,${'iVBORw0KGgo'.repeat(50)}`;
const GOTO = `https://www.google.com/goto?url=CAES${'aB3_-xYz'.repeat(30)}==`;

let projectDir: string;
let urls: URL[];

function stubReply(body: unknown): void {
	globalThis.fetch = (async (url: string | URL | Request) => {
		urls.push(new URL(String(url)));
		return new Response(JSON.stringify(body), { status: 200 });
	}) as unknown as typeof fetch;
}

async function runTool(args: Record<string, unknown>): Promise<string> {
	const tool = web_search as unknown as {
		execute: (a: unknown, ctx: { directory: string }) => Promise<string>;
	};
	return tool.execute(args, { directory: projectDir });
}

beforeEach(() => {
	urls = [];
	projectDir = canonicalMkdtemp('web-search-searchapi-');
	mkdirSync(join(projectDir, '.opencode'));
	writeFileSync(
		join(projectDir, '.opencode', 'opencode-swarm.json'),
		JSON.stringify({
			council: { general: { enabled: true, searchProvider: 'searchapi' } },
		}),
	);
	process.env.SEARCHAPI_API_KEY = 'sa-FAKE';
});

afterEach(() => {
	globalThis.fetch = REAL_FETCH;
	if (SAVED_ENV === undefined) delete process.env.SEARCHAPI_API_KEY;
	else process.env.SEARCHAPI_API_KEY = SAVED_ENV;
	removeTreeWithRetry(projectDir);
});

describe('web_search with searchProvider "searchapi"', () => {
	test('applies freshness, cites evidence and leaks no base64 to the output or the cache', async () => {
		stubReply({
			search_metadata: { status: 'Success' },
			organic_results: [
				{
					title: 'Post',
					link: GOTO,
					snippet: 'About the post',
					domain: 'example.com',
					favicon: IMAGE,
					thumbnail: IMAGE,
				},
				{ title: 'Other', link: 'https://example.org/', snippet: 'Two' },
			],
		});
		const output = await runTool({
			query: 'swarm agents',
			freshness: 'week',
			max_results: 1,
		});
		const parsed = JSON.parse(output);
		expect(parsed).toMatchObject({
			success: true,
			freshness: 'week',
			totalResults: 1,
			evidence: { stored: true },
		});
		expect(urls[0].searchParams.get('time_period')).toBe('last_week');
		expect(parsed.results).toEqual([
			{
				title: 'Post (example.com)',
				url: GOTO,
				snippet: 'About the post',
				evidenceRef: parsed.evidence.refs[0],
				threatLevel: 'none',
			},
		]);
		const cache = readFileSync(join(projectDir, parsed.evidence.path), 'utf8');
		expect(cache).toContain('About the post');
		for (const text of [output, cache]) {
			expect(text).not.toMatch(/data:image|base64/);
		}
	});

	test('a failed search is reported as failed, an empty one as empty', async () => {
		stubReply({ search_metadata: { status: 'Error' }, error: 'Failed' });
		expect(JSON.parse(await runTool({ query: 'q' }))).toMatchObject({
			success: false,
			reason: 'search_failed',
		});
		stubReply({
			search_metadata: { status: 'Success' },
			error: "Google didn't return any results.",
		});
		expect(JSON.parse(await runTool({ query: 'q' }))).toMatchObject({
			success: true,
			totalResults: 0,
		});
	});

	test('unknown vendor error text with success and no rows is an empty result', async () => {
		stubReply({
			search_metadata: { status: 'Success' },
			error: 'Google found nothing for this query',
		});
		expect(JSON.parse(await runTool({ query: 'q' }))).toMatchObject({
			success: true,
			totalResults: 0,
			results: [],
		});
	});

	test('without SEARCHAPI_API_KEY it reports the missing key and sends nothing', async () => {
		delete process.env.SEARCHAPI_API_KEY;
		stubReply({});
		expect(JSON.parse(await runTool({ query: 'q' }))).toMatchObject({
			success: false,
			reason: 'missing_api_key',
		});
		expect(urls).toHaveLength(0);
	});
});
