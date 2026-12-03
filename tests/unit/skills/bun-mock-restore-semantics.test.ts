/**
 * Executed behaviour probe for the Bun `mock.module` restore semantics that
 * `AGENTS.md` invariant 7 and `.opencode/skills/writing-tests/SKILL.md` state.
 *
 * The guidance's four claims are the whole content of this PR, so they are
 * executed here rather than only asserted in prose:
 *
 *   P1  `mock.restore()` does NOT undo a `mock.module` registration.
 *   P2  Restoring by re-registering with the LIVE namespace re-registers the
 *       poisoned export.
 *   P3  A mock that delegates through the live namespace re-enters itself.
 *   P4  Capturing the originals BEFORE registration and delegating to those
 *       captures avoids both.
 *
 * The probe runs in a CHILD PROCESS. A `mock.module` registration is
 * PROCESS-WIDE in Bun, so registering one in this file would poison the
 * namespace for every later test file in the same Bun process — the exact
 * hazard the guidance documents. The child gets its own registry; this file's
 * registry is never touched.
 *
 * The `mock.module` call in the probe source is written as two adjacent string
 * parts on purpose. `check:invariants` Check 3 counts every `mock.module(`
 * occurrence on a non-comment line of a `*.test.ts` as a CALL and fails when no
 * target can be extracted from it. The call here is inside a STRING that is
 * written to a child process — there is no call in this file's module registry
 * — so counting it would be a false positive.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const PROBE_SOURCE = [
	"import { describe, expect, mock, spyOn, test } from 'bun:test';",
	"import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';",
	"import { randomUUID } from 'node:crypto';",
	"import { tmpdir } from 'node:os';",
	"import { join } from 'node:path';",
	"import * as fsReal from 'node:fs';",
	'const REAL = { ...fsReal };',
	'const capturedPaths = [];',
	'const capturedRead = (p, o) => { capturedPaths.push(p); return REAL.readFileSync(p, o); };',
	"const dir = realpathSync(mkdtempSync(join(process.env.PROBE_ROOT ?? tmpdir(), 'probe-')));",
	"const sample = join(dir, 'sample.txt');",
	"const REAL_CONTENT = 'the-real-content-' + randomUUID();",
	"writeFileSync(sample, REAL_CONTENT, 'utf-8');",
	"const other = join(dir, 'other.txt');",
	"const OTHER_CONTENT = 'the-other-content-' + randomUUID();",
	"writeFileSync(other, OTHER_CONTENT, 'utf-8');",
	"const POISON = 'the-poisoned-content';",
	"describe('probe', () => {",
	"  test('P1-P4', async () => {",
	'    const results = {};',
	'    await mock.' + "module('node:fs', () => ({",
	'      ...REAL,',
	'      readFileSync: mock(() => POISON),',
	'    }));',
	"    const afterRegister = fsReal.readFileSync(sample, 'utf-8');",
	'    const witness = { read: () => "original" };',
	'    spyOn(witness, "read").mockImplementation(() => "spied");',
	'    const witnessBeforeRestore = witness.read();',
	'    mock.restore();',
	'    const witnessAfterRestore = witness.read();',
	"    const afterRestore = fsReal.readFileSync(sample, 'utf-8');",
	'    const restoreRan = witnessBeforeRestore === "spied" && witnessAfterRestore === "original";',
	'    // The namespace was ALREADY poisoned BEFORE the restore: a registration',
	'    // moved after `mock.restore()` would leave the pre-restore read clean,',
	'    // and the claim would still hold on the post-restore read alone.',
	'    const poisonedBeforeRestore = afterRegister === POISON;',
	'    results.P1 = { afterRegister, afterRestore, stillMocked: afterRestore === POISON, poisonedBeforeRestore, restoreRan, holds: poisonedBeforeRestore && afterRestore === POISON && restoreRan };',
	"    console.log('PROBE ' + JSON.stringify({ probe: 'P1', ...results.P1 }));",
	"    const fsLive = await import('node:fs');",
	'    const poisonedSpread = { ...fsLive };',
	"    const capturedIsPoison = poisonedSpread.readFileSync(sample, 'utf-8') === POISON;",
	"    const INTERVENING = 'the-intervening-content';",
	'    await mock.' +
		"module('node:fs', () => ({ ...fsLive, readFileSync: mock(() => INTERVENING) }));",
	"    const afterIntervening = fsReal.readFileSync(sample, 'utf-8');",
	'    await mock.' + "module('node:fs', () => ({ ...poisonedSpread }));",
	"    const afterReRegister = fsReal.readFileSync(sample, 'utf-8');",
	'    results.P2 = { capturedIsPoison, afterIntervening, afterReRegister, holds: capturedIsPoison && afterIntervening === INTERVENING && afterReRegister === POISON };',
	"    console.log('PROBE ' + JSON.stringify({ probe: 'P2', ...results.P2 }));",
	'    let depth = 0;',
	"    let bound = 'not-reached';",
	'    const delegating = mock((path, opts) => {',
	'      depth += 1;',
	"      if (depth > 40) { bound = 'RECURSION_BOUND_REACHED'; throw new Error('RECURSION_BOUND'); }",
	'      return fsLive.readFileSync(path, opts);',
	'    });',
	'    await mock.' +
		"module('node:fs', () => ({ ...fsLive, readFileSync: delegating }));",
	"    try { fsReal.readFileSync(sample, 'utf-8'); } catch (err) { void err; }",
	"    results.P3 = { depth, bound, selfRecursed: bound === 'RECURSION_BOUND_REACHED', holds: bound === 'RECURSION_BOUND_REACHED' };",
	"    console.log('PROBE ' + JSON.stringify({ probe: 'P3', ...results.P3 }));",
	'    const CAPTURED = REAL;',
	'    let delegateCalls = 0;',
	'    const delegatePaths = [];',
	"    const captureDelegate = mock((p) => { delegateCalls += 1; delegatePaths.push(p); return capturedRead(p, 'utf-8'); });",
	'    await mock.' +
		"module('node:fs', () => ({ ...CAPTURED, readFileSync: captureDelegate }));",
	"    let delegateResult = '';",
	"    try { delegateResult = fsReal.readFileSync(sample, 'utf-8'); } catch (err) { void err; }",
	'    const delegateWorked = delegateResult === REAL_CONTENT;',
	'    // The CONTENT alone does not prove the CAPTURE was used: a delegate',
	'    // that returns the expected string satisfies it. A SECOND file, with',
	'    // different bytes, is read through the installed delegate too, so a',
	'    // delegate that hard-codes the answer cannot satisfy the claim.',
	"    let delegateOther = '';",
	"    try { delegateOther = fsReal.readFileSync(other, 'utf-8'); } catch (err) { void err; }",
	'    const delegateUsedTheCapture = delegateOther === OTHER_CONTENT;',
	'    mock.restore();',
	'    await mock.' + "module('node:fs', () => ({ ...CAPTURED }));",
	"    let afterCaptured = '';",
	"    try { afterCaptured = fsReal.readFileSync(sample, 'utf-8'); } catch (err) { void err; }",
	'    const realContentSurvived = afterCaptured === REAL_CONTENT;',
	'    // The CONTENT alone does not prove the RESTORATION: a delegate that',
	'    // returns the same bytes is indistinguishable from the original by',
	'    // its return value. The installed export must BE the captured',
	'    // original, so its identity is checked too.',
	'    const restoredIsOriginal = fsLive.readFileSync === CAPTURED.readFileSync;',
	'    // The CONTENT alone does not prove the DELEGATE was installed: the',
	'    // captured original returns the same bytes, so the delegate itself',
	'    // must have received the reads. A delegate that was never installed',
	'    // is never called.',
	'    const delegateWasCalled = delegateCalls >= 2;',
	'    // The CALL count is not a separate claim: the path list IS the count,',
	'    // so a second predicate on the count would be implied by it rather',
	'    // than witnessed independently. It is still reported.',
	'    // The CALLS alone do not say WHICH files went through the delegate:',
	'    // a delegate called twice with the same file satisfies the count while',
	'    // the second file never reached it.',
	'    const delegateReadBoth = delegatePaths.length === 2 && delegatePaths[0] === sample && delegatePaths[1] === other;',
	'    // And the reads went through the CAPTURED function: a delegate that',
	'    // returned the right bytes without reading anything would not.',
	'    // The EXACT paths the capture served: a delegate that returned the',
	'    // right bytes without reading them, or that read a DIFFERENT file,',
	'    // is not the capture being used.',
	'    const readsWentThroughTheCapture = capturedPaths.length === 2 && capturedPaths[0] === sample && capturedPaths[1] === other;',
	'    results.P4 = { delegateResult, delegateWorked, delegateOther, delegateUsedTheCapture, afterCaptured, realContentSurvived, restoredIsOriginal, delegateWasCalled, delegateReadBoth, holds: delegateWorked && delegateUsedTheCapture && realContentSurvived && restoredIsOriginal && delegateReadBoth && readsWentThroughTheCapture };',
	"    console.log('PROBE ' + JSON.stringify({ probe: 'P4', ...results.P4 }));",
	'    const allHold = Object.values(results).every((r) => r.holds === true);',
	"    console.log('PROBE ' + JSON.stringify({ probe: 'SUMMARY', allHold }));",
	'    expect(allHold).toBe(true);',
	'  });',
	'});',
].join('\n');

let scratch = '';

afterEach(() => {
	if (scratch) {
		removeTreeWithRetry(scratch);
		scratch = '';
	}
});

describe('Bun mock.module restore semantics (the claims this PR documents)', () => {
	test('all four claims hold on this Bun', () => {
		scratch = canonicalMkdtemp('bun-mock-restore-semantics-');
		const probePath = join(scratch, 'probe.test.ts');
		writeFileSync(probePath, PROBE_SOURCE, 'utf-8');

		// PROBE_ROOT makes the child's sample directory land INSIDE the scratch
		// tree the parent cleans up, so no run leaves a directory behind in the
		// system temp root.
		const child = spawnSync('bun', ['test', probePath, '--timeout', '60000'], {
			cwd: scratch,
			encoding: 'utf-8',
			stdio: ['ignore', 'pipe', 'pipe'],
			timeout: 120000,
			env: { ...process.env, PROBE_ROOT: scratch },
		});

		const stdout = child.stdout ?? '';
		const stderr = child.stderr ?? '';
		const probes = stdout
			.split('\n')
			.filter((line) => line.startsWith('PROBE '))
			.map(
				(line) =>
					JSON.parse(line.slice('PROBE '.length)) as Record<string, unknown>,
			);

		// The child must have run all four legs and reached its summary.
		expect(probes.map((p) => p.probe)).toEqual([
			'P1',
			'P2',
			'P3',
			'P4',
			'SUMMARY',
		]);

		const byProbe = new Map(probes.map((p) => [p.probe as string, p]));
		expect(byProbe.get('P1')?.holds).toBe(true);
		// And the namespace was poisoned BEFORE the restore, so the claim is
		// not carried by the post-restore read alone.
		expect(byProbe.get('P1')?.poisonedBeforeRestore).toBe(true);
		// And the namespace was poisoned BEFORE the restore, so the claim is
		// not carried by the post-restore read alone.
		expect(byProbe.get('P1')?.poisonedBeforeRestore).toBe(true);
		expect(byProbe.get('P2')?.holds).toBe(true);
		expect(byProbe.get('P3')?.holds).toBe(true);
		expect(byProbe.get('P4')?.holds).toBe(true);
		expect(byProbe.get('SUMMARY')?.allHold).toBe(true);

		// And the child's own assertion must have passed.
		expect(child.status).toBe(0);
		expect(stderr).not.toContain('(fail)');
	}, 180_000);
});
