import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const FIXTURE_PATH = fileURLToPath(
	new URL('./retrospective-identity-fixture.json', import.meta.url),
);
const EXTRACTOR_PATH = 'scripts/retrospective-extract.py';
const PROCESS_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 16 * 1024;

type Fixture = {
	schema: string;
	limits: { max_output_bytes: number; allowlist: string[] };
	cases: Array<{
		id: string;
		expected: Record<string, unknown>;
	}>;
};

function expectSubset(actual: unknown, expected: unknown): void {
	if (
		expected === null ||
		typeof expected !== 'object' ||
		Array.isArray(expected)
	) {
		expect(actual).toEqual(expected);
		return;
	}
	expect(actual).toBeTruthy();
	for (const [key, value] of Object.entries(expected)) {
		expectSubset((actual as Record<string, unknown>)[key], value);
	}
}

function runPython(args: string[]) {
	const python =
		process.env.PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3');
	return spawnSync(python, ['-B', ...args], {
		cwd: REPO_ROOT,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: PROCESS_TIMEOUT_MS,
		maxBuffer: MAX_OUTPUT_BYTES,
		windowsHide: true,
	});
}

describe('bounded retrospective extractor fixture integration', () => {
	test('resolves all four synthetic identity and privacy cases through the CLI', () => {
		const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as Fixture;
		const result = runPython([EXTRACTOR_PATH, '--fixture', FIXTURE_PATH]);

		expect(result.error).toBeUndefined();
		expect(result.status, result.stderr?.slice(0, 512)).toBe(0);
		expect(result.stderr).toBe('');
		expect(Buffer.byteLength(result.stdout ?? '', 'utf8')).toBeLessThanOrEqual(
			fixture.limits.max_output_bytes,
		);

		const output = JSON.parse(result.stdout ?? '') as {
			schema: string;
			cases: Array<{ id: string; report: Record<string, unknown> }>;
		};
		expect(Object.keys(output).sort()).toEqual(['cases', 'schema']);
		expect(output.schema).toBe('session-retrospective-fixture-report-v1');
		expect(output.cases.map(({ id }) => id)).toEqual(
			fixture.cases.map(({ id }) => id),
		);
		expect(output.cases).toHaveLength(4);

		const expectedById = new Map(
			fixture.cases.map((item) => [item.id, item.expected]),
		);
		const oracleFields = new Set([
			'output_fields_allowed_only',
			'output_byte_limit',
			'output_contains_private_marker',
			'forbidden_output_substrings',
			'choose_newest',
		]);
		for (const { id, report } of output.cases) {
			const expected = expectedById.get(id);
			expect(expected).toBeDefined();
			const structuralExpected = Object.fromEntries(
				Object.entries(expected ?? {}).filter(
					([key]) => !oracleFields.has(key),
				),
			);
			expectSubset(report, structuralExpected);
			expect(report.root_session_id).not.toBeUndefined();
			expect(
				Object.keys(report).every(
					(key) => key === 'schema' || fixture.limits.allowlist.includes(key),
				),
			).toBe(true);
			expect(report.choose_newest).toBeUndefined();
			expect(report.zcode_roots_consulted).toBeUndefined();
			if (report.coverage && typeof report.coverage === 'object') {
				const coverageKeys = [
					'messages_read',
					'messages_total',
					'parts_read',
					'parts_total',
					'children_seen',
					'children_captured',
					'missing_child_ids',
					'parse_failures',
				];
				expect(
					Object.keys(report.coverage).every((key) =>
						coverageKeys.includes(key),
					),
				).toBe(true);
			}

			const serializedReport = JSON.stringify(report);
			expect(Buffer.byteLength(serializedReport, 'utf8')).toBeLessThanOrEqual(
				fixture.limits.max_output_bytes,
			);
			for (const forbidden of (expected?.forbidden_output_substrings as
				| string[]
				| undefined) ?? []) {
				expect(serializedReport).not.toContain(forbidden);
			}
			if (expected?.output_fields_allowed_only === true) {
				expect(
					Object.keys(report).every(
						(key) => key === 'schema' || fixture.limits.allowlist.includes(key),
					),
				).toBe(true);
			}
			if (expected?.output_contains_private_marker === false) {
				expect(serializedReport).not.toContain('[PRIVATE-MARKER-A]');
			}
		}

		const privacyCase = output.cases.find(
			({ id }) => id === 'private-markers-excluded-and-coverage-bounded',
		);
		expect(privacyCase).toBeDefined();
		expect(privacyCase?.report.observations).toEqual([
			{ kind: 'allowed_observation', message_id: 'm1', sequence: 1 },
		]);
		expect(JSON.stringify(privacyCase?.report)).not.toContain(
			'synthetic finding',
		);
	});

	test('reads actual synthetic SQLite and JSONL records without exposing payloads', () => {
		const result = runPython([
			'-m',
			'unittest',
			'discover',
			'-s',
			'tests/unit/skills',
			'-p',
			'test_retrospective_sources.py',
		]);
		expect(result.error).toBeUndefined();
		expect(result.stderr).toContain('Ran 7 tests');
		expect(result.status).toBe(0);
	});
});
