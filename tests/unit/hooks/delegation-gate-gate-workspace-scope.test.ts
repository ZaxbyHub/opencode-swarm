/**
 * Gate workspace-scope resolution (2026-12-03 consumer field incident, session
 * 4cf2e1b2).
 *
 * Field arc this pins: the 3.17 morning Stage-B gates (2 reviewers + 2 TEs,
 * dispatched in parallel) recorded `workspace.scope = "3.17"` — the bare task
 * id — because the architect session carried no live declared coder scope at
 * dispatch time. deriveScopeFiles drops bare task ids, so compareStageBWorkspace
 * fell back to the strict whole-tree legs; the gates' own scratch probes
 * (tools/native_reference/scratch_t317_*.py) drifted the whole-tree dirtyHash
 * (d54c1387… → 46c327a0…, gitHead unchanged) and three fresh verdicts were
 * flipped stale. The same shape hit the 3.21 gates (scope "3.21",
 * changedFileHashes 0). The gate prompts DID name the files under review via
 * FILE: directives — that list is the natural workspace scope.
 *
 * Pins the resolution order: declared coder scope wins; otherwise the prompt's
 * FILE: directives (including the parenthetical-annotation form observed in
 * the field prompts); ANY malformed directive line fails closed to the bare
 * task-id fallback (enforce mode — a well-formed subset must never silently
 * narrow the review scope); without directives the fallback survives.
 * Falsification: the pre-fix composition returned the bare task id whenever
 * declaredCoderScope was empty, regardless of FILE: directives.
 */
import { describe, expect, test } from 'bun:test';
import { resolveGateWorkspaceScope } from '../../../src/hooks/delegation-gate';

describe('resolveGateWorkspaceScope (2026-12-03 field incident)', () => {
	test('a live declared coder scope still wins (unchanged authority order)', () => {
		expect(
			resolveGateWorkspaceScope(
				['src/a.py', 'src/b.py'],
				{ prompt: 'TASK: 3.17\nFILE: other/x.py' },
				'3.17',
			),
		).toBe('src/a.py,src/b.py');
	});

	test('FILE: directives become the scope when no coder scope is declared', () => {
		// The exact 3.21-TE prompt shape: one path per FILE: line, with a
		// parenthetical annotation suffix (stripped by the directive parser).
		expect(
			resolveGateWorkspaceScope(
				null,
				{
					prompt:
						'TASK: Adversarial-Pruefung Task 3.21\n' +
						'FILE: tools/native_reference/native_deposit_market.py (refaktoriert: Helfer)\n' +
						'FILE: tests/prompt09_native/test_3_17_adversarial_attack_vectors_scratch.py (12 Vektoren)\n' +
						'CONSTRAINT: nur Analyse',
				},
				'3.21',
			),
		).toBe(
			'tools/native_reference/native_deposit_market.py,tests/prompt09_native/test_3_17_adversarial_attack_vectors_scratch.py',
		);
	});

	test('a single FILE: directive covers the single-file review case', () => {
		expect(
			resolveGateWorkspaceScope(
				null,
				{ prompt: 'TASK: 1.8\nFILE: AGENTS.md\nGATES: lint=skipped' },
				'1.8',
			),
		).toBe('AGENTS.md');
	});

	test('ANY malformed directive line fails closed to the task-id fallback (enforce mode)', () => {
		// Cubic review on #4032: silently skipping the malformed comma-multi
		// file line would narrow the review scope to the well-formed subset —
		// changes to the dropped files would no longer invalidate the verdict
		// (fail-open vs the historical whole-tree fallback). Enforce mode
		// nulls the whole set and the caller falls back to the bare task id.
		expect(
			resolveGateWorkspaceScope(
				null,
				{
					prompt:
						'TASK: 3.22\n' +
						'FILE: doc/a.py (Kern), doc/b.py, doc/c.py\n' +
						'FILE: doc/d.py\n',
				},
				'3.22',
			),
		).toBe('3.22');
	});

	test('without directives and without a declared scope the bare task id fallback survives', () => {
		expect(
			resolveGateWorkspaceScope(null, { prompt: 'TASK: 3.17 review' }, '3.17'),
		).toBe('3.17');
		expect(
			resolveGateWorkspaceScope([], { description: 'review 3.17' }, '3.17'),
		).toBe('3.17');
	});

	test('a null evidenceTaskId with no scope sources yields null (unchanged)', () => {
		expect(
			resolveGateWorkspaceScope(null, { prompt: 'TASK: free review' }, null),
		).toBeNull();
	});
});
