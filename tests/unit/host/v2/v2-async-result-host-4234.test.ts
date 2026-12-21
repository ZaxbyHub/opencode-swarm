/**
 * Issue #4234 (A1): `isV2AsyncSubagentResultHost` and its threading.
 *
 * The predicate is true ONLY for a parsed 2.x version string whose minor is >= 4
 * (OpenCode 2.4+ returns subagent results asynchronously through the legacy
 * dialect). setup.ts passes it to the shared init as
 * `V2InitInput.v2AsyncSubagentResultHost`, and the dialect stays `legacy` on 2.4+.
 *
 * Mutation targets:
 *  - changing `>= 4` to `> 4` fails 2.4.0/2.4.3;
 *  - dropping the `2\.` anchor fails 3.0.0 / 1.14.0 style rows;
 *  - dropping the `typeof value !== 'string'` guard fails 24 / null (they would
 *    otherwise be coerced by the regex engine);
 *  - not threading the field from setup.ts leaves it `undefined`, which the
 *    strict `toBe(true)` / `toBe(false)` assertions reject.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	isV2AsyncSubagentResultHost,
	resolveV2SubagentDialect,
} from '../../../../src/host/v2/native-async-mode';
import { openCodeSwarmV2Setup } from '../../../../src/host/v2/setup';
import type { V1HooksSubset, V2InitInput } from '../../../../src/host/v2/types';
import { resetSwarmState } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

describe('isV2AsyncSubagentResultHost predicate (#4234 A1)', () => {
	test.each([
		'2.4.0',
		'2.4.3',
		'2.6.4',
		'2.10.0',
		'2.99.1',
		'2.6.4-beta.1',
		'2.4.3+build',
	])('true for %p', (version) => {
		expect(isV2AsyncSubagentResultHost(version)).toBe(true);
	});

	test.each([
		'2.3.2',
		'2.3.0',
		'2.0.29',
		'2.2.9',
		'1.14.0',
		'3.0.0',
		'3.4.0',
		'0.4.0',
		'12.4.0',
		'2.4',
		'2.4.',
		'v2.4.0',
		' 2.4.0',
		'2.4.0 ',
		'2.4.x',
		'2.-4.0',
		'garbage',
		'',
	])('false for the string %p', (version) => {
		expect(isV2AsyncSubagentResultHost(version)).toBe(false);
	});

	// The suffix grammar deliberately matches isKnownNativeAsyncSubagentVersion
	// (one `[-+]` segment). A version with BOTH a prerelease and build metadata
	// is unrecognized there too, so it fails closed: the default stays off and
	// the untracked-async fail-safe keeps the task blocked with a recovery hint.
	test('2.4.0-rc.1+sha.abc (prerelease AND build) fails closed like the 2.3 parser', () => {
		expect(isV2AsyncSubagentResultHost('2.4.0-rc.1+sha.abc')).toBe(false);
	});

	// A plain loop, not test.each: bun's test.each spreads array rows and hangs on
	// an empty-array row, which is exactly one of the shapes under test.
	test('false for every non-string value', () => {
		const values: unknown[] = [
			undefined,
			null,
			24,
			2.4,
			true,
			{},
			[],
			['2.4.0'],
			{ toString: () => '2.4.0' },
		];
		for (const value of values) {
			expect(isV2AsyncSubagentResultHost(value)).toBe(false);
		}
	});

	test('is disjoint from the 2.3 native dialect: no version is both', () => {
		for (const version of ['2.3.0', '2.3.2', '2.4.0', '2.4.3', '2.6.4']) {
			const native = resolveV2SubagentDialect(version) === 'native-2.3';
			expect(native && isV2AsyncSubagentResultHost(version)).toBe(false);
		}
	});
});

describe('resolveV2SubagentDialect is unchanged by #4234', () => {
	test.each([
		'2.4.0',
		'2.4.3',
		'2.6.4',
		'2.10.0',
		'2.6.4-beta.1',
	])('2.4+ host %p stays legacy (argument mapping unchanged)', (version) => {
		expect(resolveV2SubagentDialect(version)).toBe('legacy');
	});

	test('2.3.x keeps native-2.3', () => {
		expect(resolveV2SubagentDialect('2.3.0')).toBe('native-2.3');
		expect(resolveV2SubagentDialect('2.3.2')).toBe('native-2.3');
	});
});

describe('setup threads v2AsyncSubagentResultHost into runInit (#4234 A1)', () => {
	let directory = '';

	afterEach(() => {
		resetSwarmState();
		if (directory) removeTreeWithRetry(directory);
		directory = '';
	});

	async function captureInit(version: unknown): Promise<V2InitInput> {
		directory = canonicalMkdtemp('swarm-v2-async-host-');
		const inputs: V2InitInput[] = [];
		const ctx = {
			app: { name: 'opencode', version, channel: 'test' },
			location: {
				directory,
				workspaceID: 'w',
				project: { id: 'p', directory, canonical: directory },
			},
			options: {},
			tool: {
				transform: async () => ({ dispose: async () => {} }),
				reload: async () => {},
				list: async () => [],
				hook: async () => ({ dispose: async () => {} }),
			},
			agent: {
				transform: async () => ({ dispose: async () => {} }),
				reload: async () => {},
			},
			command: {
				transform: async () => ({ dispose: async () => {} }),
				reload: async () => {},
			},
			session: { hook: async () => ({ dispose: async () => {} }) },
			event: { subscribe: () => (async function* () {})() },
			permission: {},
		} as never;
		const deps = {
			runInit: async (input: V2InitInput): Promise<V1HooksSubset> => {
				inputs.push(input);
				return {
					tool: {},
					agent: {},
					config: async () => {},
					event: async () => {},
					dispose: async () => {},
				} as V1HooksSubset;
			},
		};
		const cleanup = await openCodeSwarmV2Setup(ctx, deps as never);
		await cleanup();
		expect(inputs).toHaveLength(1);
		return inputs[0] as V2InitInput;
	}

	test.each([
		'2.6.4',
		'2.4.0',
		'2.4.3',
		'2.10.0',
	])('host %p: the flag is exactly true and the dialect stays legacy', async (version) => {
		const input = await captureInit(version);
		expect(input.v2AsyncSubagentResultHost).toBe(true);
		expect(input.subagentDialect).toBe('legacy');
	});

	test('host 2.3.2: the flag is exactly false and the dialect is native-2.3', async () => {
		const input = await captureInit('2.3.2');
		expect(input.v2AsyncSubagentResultHost).toBe(false);
		expect(input.subagentDialect).toBe('native-2.3');
	});

	test.each([
		'1.14.0',
		'2.0.29',
		'3.0.0',
		'garbage',
		'',
		undefined,
		24,
	])('host %p: the flag is exactly false (never undefined)', async (version) => {
		const input = await captureInit(version);
		expect(input.v2AsyncSubagentResultHost).toBe(false);
		expect(input.subagentDialect).toBe('legacy');
	});
});
