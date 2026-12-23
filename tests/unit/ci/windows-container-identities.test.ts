import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateRepository } from '../../../scripts/ci/repository-validation';
import { parseBunIdentities } from '../../../scripts/ci/windows-container/bun-identities';
import { parseBunRowCounts } from '../../../scripts/ci/windows-container/suite-receipts';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

test('same-run Bun receipts distinguish duplicate pass, skip and todo across files', async () => {
	const root = canonicalMkdtemp('swarm-receipts-');
	try {
		const files = ['tests/security/a.test.ts', 'tests/security/b.test.ts'];
		await mkdir(join(root, 'tests/security'), { recursive: true });
		for (const file of files) {
			await writeFile(
				join(root, file),
				`import { describe, test } from 'bun:test';
				describe('outer & <inner>', () => describe('nested > scope', () => {
					const name = 'repeat "λ"\\nsecond line';
					test(name, () => {});
					test(name, () => {});
					test.skip(name, () => {});
					test.todo(name);
				}));`,
			);
		}
		const {
			results: [row],
		} = await validateRepository({
			root,
			mode: 'full',
			surfaces: ['security'],
			bunJUnitDir: root,
		});
		expect(row.status).toBe('passed');
		const counts = parseBunRowCounts(row);
		expect(counts).toEqual({
			passed: 4,
			skipped: 2,
			todo: 2,
			files: 2,
			total: 8,
		});
		expect(row.argv).toContain('--reporter=junit');
		const xml = await readFile(join(root, '0.xml'), 'utf8');
		const cases = parseBunIdentities(xml, counts, files);
		// Exercise both reporter separators independently of the host OS.
		for (const prefix of ['tests/security/', 'tests\\security\\']) {
			const relative = xml.replaceAll(/tests[\\/]security[\\/]/g, prefix);
			expect(relative).toContain(`file="${prefix}a.test.ts"`);
			expect(parseBunIdentities(relative, counts, files)).toEqual(cases);
			const absolute = relative.replaceAll(
				prefix,
				'C:\\swarm\\tests\\security\\',
			);
			expect(parseBunIdentities(absolute, counts, files, 'C:\\swarm')).toEqual(
				cases,
			);
			expect(() =>
				parseBunIdentities(absolute, counts, files, 'C:\\other'),
			).toThrow();
		}
		for (const file of files) {
			expect(cases.filter((c) => c.file === file)).toEqual(
				(['pass', 'pass', 'skip', 'todo'] as const).map((status, i) => ({
					file,
					status,
					occurrence: i + 1,
					title: [
						'outer & <inner>',
						'nested > scope',
						'repeat "λ"\nsecond line',
					],
				})),
			);
		}
		for (const invalid of [
			'',
			xml.slice(0, -12),
			xml + xml,
			xml.replace('message="TODO"', ''),
			xml.replace('<skipped />', '<failure />'),
			xml.replaceAll('a.test.ts', 'b.test.ts'),
			xml.replace('tests="4"', 'tests="3"'),
			xml.replace('failures="0"', 'failures="1"'),
			xml.replace('repeat', 're&#65;peat'),
			xml.replace(/<testcase [^>]+\/>/, ''),
		]) {
			expect(() => parseBunIdentities(invalid, counts, files)).toThrow();
		}
		// A zero-pass report is evidence of non-execution, never a pass credit.
		for (const file of files) {
			await writeFile(
				join(root, file),
				`import {test} from 'bun:test';
				test.skip('x', () => {}); test.skip('x', () => {}); test.todo('x'); test.todo('x');`,
			);
		}
		const second = await validateRepository({
			root,
			mode: 'full',
			surfaces: ['security'],
			bunJUnitDir: join(root, 'tests'),
		});
		const only = parseBunRowCounts(second.results[0]);
		expect(only).toEqual({
			passed: 0,
			skipped: 4,
			todo: 4,
			files: 2,
			total: 8,
		});
		const raw = await readFile(join(root, 'tests', '0.xml'), 'utf8');
		const identities = parseBunIdentities(
			raw.replaceAll('tests/security/', 'tests\\security\\'),
			only,
			files,
		);
		expect(identities.map((c) => c.status)).toEqual([
			'skip',
			'skip',
			'todo',
			'todo',
			'skip',
			'skip',
			'todo',
			'todo',
		]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test('Bun identities survive container cleanup as per-attempt evidence', async () => {
	const workflow = await readFile(
		new URL(
			'../../../.github/workflows/windows-container-ci.yml',
			import.meta.url,
		),
		'utf8',
	);
	type Step = {
		run?: string;
		uses?: string;
		if?: string;
		with: Record<string, string>;
	};
	const steps = (
		Bun.YAML.parse(workflow) as { jobs: Record<string, { steps: Step[] }> }
	).jobs['windows-container'].steps;
	const run =
		steps.find((step) => step.run?.includes('run-suite.ts'))?.run ?? '';
	expect(run.match(/\| Save-BunEvidence/g)).toHaveLength(2);
	expect(run).toContain('$LASTEXITCODE -ne 0');
	const upload = steps.find((step) =>
		step.uses?.startsWith('actions/upload-artifact@'),
	);
	expect(upload?.if).toContain("matrix.lane != 'rust'");
	expect(upload?.with.name).toContain(
		'${{ matrix.lane }}-${{ github.run_attempt }}',
	);
	expect(upload?.with.path).toBe('${{ runner.temp }}/bun-evidence.jsonl');
	expect(upload?.with['if-no-files-found']).toBe('error');
});
