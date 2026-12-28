import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

// Text pins for the plan-critic loop convergence rules (issue-tracer protocol
// 3.2.0): check-adequacy bar (W1), APPROVE is final (W2), round archive and
// progress grammar (W3), check age (W4), generated round records (W6), owner
// page and grants (W7), scope gate (W8), host plan-critic prompts (W10). Each
// pin quotes a whole normative sentence, modal included, so deleting or
// weakening the rule fails a test. The validator rules these texts describe
// are tested in tests/unit/scripts/trace-check-*.test.ts.
function read(rel: string): string {
	return fs
		.readFileSync(path.resolve(process.cwd(), rel), 'utf8')
		.replace(/\s+/g, ' ');
}

const SKILL_DIR = '.opencode/skills/issue-tracer';
const gate = read(`${SKILL_DIR}/references/critic-gate.md`);
const checks = read(`${SKILL_DIR}/references/acceptance-checks.md`);
const evidence = read(`${SKILL_DIR}/references/evidence-artifacts.md`);
const phase0 = read(`${SKILL_DIR}/references/phase-0-setup.md`);
const intake = read(`${SKILL_DIR}/references/phase-1-intake.md`);
const install = read(`${SKILL_DIR}/references/install.md`);
const prTemplate = read(`${SKILL_DIR}/assets/pr-template.md`);
const skill = read(`${SKILL_DIR}/SKILL.md`);

const ADEQUACY_RULE =
	"A finding on a check's adequacy is BLOCKING only when the check gives a wrong verdict on the tree under review (base or head) or on a named control, or when a named single-edit mutant of the planned or shipped change survives it.";

const ADEQUACY_LOWER = `a${ADEQUACY_RULE.slice(1)}`;

// Host-specific agent names may appear only inside an "(in ZCode, ...)" clause;
// SolCritic and model-family names never may (same rule as the critic-loop pins).
const withoutZcodeClauses = (text: string): string =>
	text.replace(/\(in ZCode, [^()]*\)/g, '');
const CLAUSE_SCOPED_NAMES = [
	'swarm-plan-critic',
	'swarm-counsel',
	'swarm-reviewer',
	'swarm-critic',
];
const ALWAYS_BANNED_NAMES = ['SolCritic', 'Kimi', 'GPT'];
function hostNeutralViolations(text: string): string[] {
	const stripped = withoutZcodeClauses(text);
	return [
		...CLAUSE_SCOPED_NAMES.filter((name) => stripped.includes(name)),
		...ALWAYS_BANNED_NAMES.filter((name) => text.includes(name)),
	];
}

describe('W1 check-adequacy bar', () => {
	test('What blocks carries the Check adequacy paragraph', () => {
		expect(gate).toContain(`**Check adequacy.** ${ADEQUACY_RULE}`);
		expect(gate).toContain(
			'A suite or input constructed only to evade the check is CARRY, discharged by the Phase 4.5 reviewer.',
		);
		expect(gate).toContain(
			'The author may narrow a claim about what a check excludes and state the residual in the plan.',
		);
		expect(gate).toContain(
			'If it does, that is a scope cut, which only the owner can make. The critic does not block on a residual the plan states.',
		);
		expect(gate).toContain(
			'The same bar binds the plan critic, and binds the implementation reviewer when ruling on a check amendment',
		);
	});

	test('the dispatch template carries the bar before "Return exactly"', () => {
		const bar = gate.indexOf(`Check adequacy bar: ${ADEQUACY_LOWER}`);
		expect(bar).toBeGreaterThan(-1);
		expect(bar).toBeLessThan(gate.indexOf('Return exactly:'));
		expect(gate).toContain(
			'Do not block on a residual the plan states; judge only whether that residual leaves an AC uncovered.',
		);
	});

	test('required critic question 18 names the tree, control or mutant', () => {
		expect(gate).toContain(
			'18. For each check-adequacy finding: which tree, named control, or single-edit mutant gives the wrong verdict? If none, the finding is CARRY.',
		);
	});

	test('the Phase 4.5 reviewer discharges adequacy CARRY rows with the named-mutation rule', () => {
		expect(gate).toContain(
			"Each adequacy CARRY row (a CARRY on a check's adequacy, see **Check adequacy**) is discharged here: the reviewer reads the shipped test or guard for that row and applies the named-mutation rule",
		);
		expect(gate).toContain(
			'a named mutant that survives is a NEEDS_REVISION item',
		);
		expect(gate).toContain(
			"- for each CARRY row about a check's adequacy: read the shipped test or guard, apply the named-mutation rule from `references/acceptance-checks.md` to it, and record the mutant and the test that kills it",
		);
	});
});

describe('W2 APPROVE is final', () => {
	test('After APPROVE paragraph states the stamp, the log, the amendment and the design amendment', () => {
		expect(gate).toContain(
			'**After APPROVE.** An APPROVE is final for the plan it approved; an execution outcome never restarts the loop.',
		);
		expect(gate).toContain(
			'At owner approval the orchestrator writes `plan-approved-round: <N>` and `plan-approved-sha256: <sha256 of 07-approved-plan.md>` in `state.md`.',
		);
		expect(gate).toContain(
			'Execution outcomes (tool fault, environment fault, clock wall, re-bind, reviewer finding) go to `07a-execution-log.md`, one dated entry each. They are not plan revisions and not rounds.',
		);
		expect(gate).toContain(
			'A check amendment is a section `## Amendment A<n>` in `07a-execution-log.md`',
		);
		expect(gate).toContain(
			'`ruling: <APPROVE|NEEDS_REVISION> gate=<plan-critic|implementation-review> dispatch: subagent_type=<type> invocation=<id>`',
		);
		expect(gate).toContain(
			'After three `ruling:` lines without an APPROVE the next line must be `consult: <path>`; after that, the owner decides.',
		);
		expect(gate).toContain(
			'Rule `amendment-cycles` (phases 3 and 4.5) checks ruling shape, distinct amendment headings, that the dispatch type is not general, general-purpose, explore or Explore, and that a `consult:` line follows the third ruling without an APPROVE before any fourth ruling; the owner decision after the consult, and that every amendment ends in an APPROVE, are human-enforced.',
		);
		expect(gate).toContain(
			'A design amendment (the selected fix or an AC changes) is the only cause of a new plan-critic round after approval.',
		);
		expect(gate).toContain(
			'It is recorded under `## Design amendment (round N)` in `06a-findings-ledger.md` with the reason.',
		);
	});

	test('07a-execution-log.md is an input of the plan critic, the reviewer and the template', () => {
		expect(gate).toContain(
			'- 07a-execution-log.md (when it exists: execution outcomes and check amendments recorded after owner approval)',
		);
		expect(gate).toContain(
			'`07-approved-plan.md`, `07a-execution-log.md` (when it exists), `08-test-results.md`',
		);
		expect(gate).toContain(
			'- 04-root-cause.md, 07-approved-plan.md, 07a-execution-log.md (when it exists), 08-test-results.md, 08a-recurrence-sweep.md',
		);
	});

	test('acceptance-checks.md points the amendment at the section, the ruling line and the bound', () => {
		expect(checks).toContain(
			'Record each amendment as a section `## Amendment A<n>` in `07a-execution-log.md`',
		);
		expect(checks).toContain(
			'Each ruling on it is one line in that section: `ruling: <APPROVE|NEEDS_REVISION> gate=<plan-critic|implementation-review> dispatch: subagent_type=<type> invocation=<id>`.',
		);
		expect(checks).toContain(
			'after three `ruling:` lines without an APPROVE, the next line is `consult: <path>`',
		);
		// The validator checks the shape, not the owner decision (D2).
		const scope =
			'checks ruling shape, distinct amendment headings, that the dispatch type is not general, general-purpose, explore or Explore, and that a `consult:` line follows the third ruling without an APPROVE before any fourth ruling; the owner decision after the consult, and that every amendment ends in an APPROVE, are human-enforced.';
		expect(checks).toContain(`rule \`amendment-cycles\` ${scope}`);
		expect(evidence).toContain(
			`Rule \`amendment-cycles\` (protocol \`3.2.0\`) ${scope}`,
		);
	});

	test('evidence-artifacts and phase-0 document the log and the state lines', () => {
		expect(evidence).toContain('## `07a-execution-log.md`');
		expect(evidence).toContain('## Amendment A<n>');
		expect(evidence).toContain(
			'`plan-approved-round: <N>` and `plan-approved-sha256: <64 lowercase hex>`',
		);
		expect(phase0).toContain(
			'Four optional `state.md` lines follow `next-action:` when they apply: `plan-approved-round: <N>`, `plan-approved-sha256: <64 lowercase hex>`, `rounds-carried: <n> from <slug>`, and `consults-carried: <comma list of round numbers> from <slug>`.',
		);
	});

	test('SKILL.md Phase 3 and Phase 4 bullets carry the rule in place', () => {
		expect(skill).toContain(
			'an APPROVE is final, and only a recorded design amendment opens another plan round',
		);
		expect(skill).toContain(
			'Record execution outcomes and check amendments in `07a-execution-log.md`, never as plan rounds.',
		);
	});
});

describe('W3 round archive, progress grammar, grants', () => {
	test('the live file holds the latest reply and earlier replies are archived', () => {
		expect(gate).toContain(
			"The live `06-critic-review.md` holds the latest round's raw reply, as returned; each earlier round's raw reply is kept as `06-critic-review-round<K>.md`, one round per file with a single `## Round K` heading",
		);
		expect(gate).not.toContain(
			"Keep each round's raw critic reply in `06-critic-review.md` as returned",
		);
		expect(gate).toContain(
			"Under protocol `3.2.0` the live `06-critic-review.md` holds only the latest round's raw reply, and each earlier reply is kept as `06-critic-review-round<K>.md`",
		);
	});

	test('the progress line grammar and finding-line format are stated', () => {
		expect(gate).toContain(
			'`progress: closed=<list> narrowed=<list> widened=<list> reopened=<list> new=<list> new_on_unchanged=<list> open=<n> blocking_checks=<list>`',
		);
		expect(gate).toContain(
			'where each `<list>` is comma-separated IDs with no spaces (`PC-3,PC-7`) or the word `none`',
		);
		expect(gate).toContain(
			'`PC-<n> | <CLASS> | <verbatim claim>` (a leading `- ` is allowed)',
		);
		expect(gate).toContain(
			"Classes come from each round's own reply, never from the live ledger (ledger class cells are rewritten on reclassification).",
		);
	});

	test('the count never resets at an APPROVE and carried rounds are recorded', () => {
		expect(gate).toContain('The count never resets at an APPROVE.');
		expect(gate).toContain(
			'`rounds-carried: <n> from <slug>` in `state.md`: its first round is n+1, it is treated like round 1',
		);
		expect(gate).toContain(
			'`consults-carried: <comma list of round numbers> from <slug>`',
		);
		expect(gate).toContain(
			'A trace with `rounds-carried` starts a fresh findings ledger: finding IDs restart at PC-1 in the new trace.',
		);
		expect(evidence).toContain(
			'A trace with `rounds-carried` starts a fresh findings ledger: finding IDs restart at PC-1 in the new trace.',
		);
		expect(phase0).toContain(
			'A trace with `rounds-carried` starts a fresh findings ledger: finding IDs restart at PC-1 in the new trace.',
		);
	});

	test('open-set rule and grant line format are stated', () => {
		expect(gate).toContain(
			'Open(1) is the BLOCKING and BOOKKEEPING IDs of the round-1 reply.',
		);
		expect(gate).toContain(
			'`owner-grant: rounds=<a>-<b> option=<a|b|c|d> ask=<id> quote="<verbatim owner words>"`, with absolute round numbers, `b - a + 1 <= 4`, and no overlap between grants.',
		);
		expect(gate).toContain(
			'Option (d) is recorded this way by definition; options (a), (b) and (c) are recorded this way when the redesigned, waived or cut plan needs the critic again. Option (e) grants no round.',
		);
		expect(gate).toContain(
			'phase 5 rule `pr-owner-grants` fails when a grant quote is absent from the `## Owner grants` section of `10-pr-body.md`',
		);
		expect(prTemplate).toContain('## Owner grants');
	});
});

describe('W4 check age', () => {
	test('a check blocking three rounds running makes the round STALLED', () => {
		expect(gate).toContain(
			'a check id that appears in `blocking_checks` of rounds N-2, N-1 and N makes round N STALLED, whatever the finding IDs are and whatever `open` did.',
		);
		expect(gate).toContain(
			'`blocking_checks` lists the acceptance check ids (`C2,C13`) that have an open BLOCKING finding this round',
		);
	});

	test('the consult answers whether the approach is wrong and what residual is stated', () => {
		expect(gate).toContain(
			'`approach: <RIGHT|WRONG> - <reason>` and `residual: <text or none>`',
		);
		expect(gate).toContain(
			'appends the two lines under a new `## Consult (round N, approach)` heading; asking the same helper is not second-opinion shopping',
		);
		expect(gate).toContain(
			'A WRONG answer means no further prose and no recognizer patch: a prototype of a different approach, or a narrowed claim with a stated residual (**Check adequacy**), comes first.',
		);
	});
});

describe('W5 and W6 runtime oracles, revert probe, round records', () => {
	test('runtime oracle bullet and the revert-probe log path', () => {
		expect(checks).toContain('**Runtime oracles inside a check.**');
		expect(checks).toContain(
			'(1) source reading may select the subject to run, never prove its behaviour',
		);
		expect(checks).toContain(
			"(3) the failing run is matched by the subject's own failure text",
		);
		expect(checks).toContain(
			"Save the revert run's output as `repro/<check>.revert.log` and record `revert-probe: RED repro/<check>.revert.log` in that check's `08-test-results.md` block",
		);
		expect(evidence).toContain('- revert-probe: RED repro/C2.revert.log');
	});

	test('record-round.sh usage, current-state plan and plan-size WARN', () => {
		expect(gate).toContain(
			'Record each round with `bash .opencode/skills/issue-tracer/scripts/record-round.sh --slug <slug> --reply <path>`',
		);
		expect(gate).toContain(
			'The script refuses (exit 2, nothing written) when `trace-check.sh ladder --reply` reports an open ID with no consult after a STALLED previous round, no owner grant covering the round being recorded, a history error, a grammar error in the reply round (ask the critic again for the same round; nothing is written), any `ladder: error` line, or a missing round-6 consult',
		);
		expect(gate).toContain(
			'or a previous round STALLED by check age whose consult has no `approach:` and `residual:` lines. Otherwise it copies the live `06-critic-review.md` to `06-critic-review-round<K>.md`',
		);
		expect(gate).toContain(
			'`05-fix-plan.md` is a current-state document, rewritten in place; superseded text goes to `repro/plan-snapshots/`.',
		);
		expect(gate).toContain(
			'`trace-check.sh phase 3` prints `WARN plan-size` when `05-fix-plan.md` is over 150000 bytes.',
		);
	});
});

describe('W7 owner page', () => {
	test('the page starts with the ladder output and lists all five options', () => {
		expect(gate).toContain(
			'Give the owner one page. It starts with the verbatim output of `trace-check.sh ladder --slug <slug>`',
		);
		expect(gate).toContain(
			"and lists all five options: (a) redesign, (b) accept a quoted residual under the PR body's `## Waivers (or none)`, (c) cut scope, (d) continue, (e) answer the owner question asked.",
		);
	});

	test('an (e) answer at the breaker grants no round', () => {
		expect(gate).toContain(
			'Option (e) grants no round. An (e) answer at the breaker therefore leaves every round above the breaker unauthorized: record no grant, run no further round, and ask the owner again for (a), (b), (c) or (d).',
		);
	});

	test('from the second breaker the recommendation is never (d), and (d) states rounds', () => {
		expect(gate).toContain(
			'From the second time the breaker fires in a trace, the recommendation is one of (a), (b) or (c), never (d).',
		);
		expect(gate).toContain(
			'Option (d) grants up to four more rounds under the ladder, and the answer states a number of rounds',
		);
	});

	test('ladder usage is documented in critic-gate.md, not SKILL.md', () => {
		expect(gate).toContain(
			'`trace-check.sh ladder --slug <slug> [--reply <path>]` prints total rounds, APPROVE rounds, the computed label per round',
		);
		expect(skill).not.toContain('trace-check.sh ladder --slug');
	});
});

describe('W8 scope gate', () => {
	test('intake requires one trace per PR and re-intake on a contract change', () => {
		expect(intake).toContain('## One trace per PR');
		expect(intake).toContain('One trace ships as one PR.');
		expect(intake).toContain(
			"When a trace's plan later needs a second PR, stop and re-run Phase 1 for the split before more plan rounds run.",
		);
		expect(intake).toContain('## Contract change');
		expect(intake).toContain(
			"When the live issue's acceptance criteria change after Phase 1 (an edit, an owner comment that adds or removes a criterion), re-run Phase 1 for the changed criteria",
		);
	});

	test('base selection lists wall-clock expiries and a fixture has one owning commit', () => {
		expect(phase0).toContain('**Wall-clock expiry list (base selection).**');
		expect(phase0).toContain(
			'list every test or check on the default branch whose result depends on the wall clock',
		);
		expect(phase0).toContain('and the date each one expires');
		expect(checks).toContain(
			'**One owning commit per fixture.** A committed check fixture has exactly one owning commit in a stack, and the plan names it.',
		);
	});
});

describe('W9 protocol 3.2.0 wiring and wording', () => {
	test('skill version is 3.2.1, protocol is 3.2.0, rollback section exists', () => {
		expect(skill).toMatch(/version: 3\.2\.1/);
		expect(phase0).toContain('protocol: 3.2.0');
		expect(evidence).toContain('protocol: 3.2.0');
		expect(phase0).toContain(
			'The validator accepts `protocol` values `3.2.0`, `3.1.0`, and `3.0.0`, and `trace-init.sh` stamps `3.2.0`.',
		);
		expect(install).toContain('`metadata.version: 3.2.1`');
		expect(install).toContain('## Rollback of protocol 3.2.0');
		expect(install).toContain('Downgrade the traces first, then revert.');
		expect(install).toContain(
			'`rollback-downgrade: <ISO date> protocol 3.2.0 -> 3.1.0 ahead of the revert of the loop-convergence change; plan-loop rules on this trace are no longer enforced`',
		);
	});

	test('every protocol 3.1.0 rule reads "and later"', () => {
		for (const [name, text] of [
			['critic-gate.md', gate],
			['evidence-artifacts.md', evidence],
			['phase-0-setup.md', phase0],
			['SKILL.md', skill],
		] as const) {
			const bare = text.match(/protocol `3\.1\.0`(?! and later)/g) ?? [];
			expect(bare, `${name}: bare protocol \`3.1.0\``).toEqual([]);
		}
		for (const rel of [
			'.opencode/skills/orchestrating-subagents/SKILL.md',
			'.claude/skills/orchestrating-subagents/SKILL.md',
		]) {
			const text = read(rel);
			expect(text).toContain(
				'Issue-tracer protocol `3.1.0` and later is stricter',
			);
			expect(text.match(/protocol `3\.1\.0`(?! and later)/g) ?? []).toEqual([]);
		}
	});

	test('orchestrating-subagents mirrors stay byte-identical', () => {
		expect(
			fs
				.readFileSync(
					path.resolve(
						process.cwd(),
						'.opencode/skills/orchestrating-subagents/SKILL.md',
					),
				)
				.equals(
					fs.readFileSync(
						path.resolve(
							process.cwd(),
							'.claude/skills/orchestrating-subagents/SKILL.md',
						),
					),
				),
		).toBe(true);
	});
});

describe('W10 host plan-critic prompts', () => {
	test('install.md tracks the exact lines a host plan-critic prompt must carry', () => {
		expect(install).toContain('## Host plan-critic prompts');
		expect(install).toContain(
			`A host plan-critic prompt must carry these two lines exactly: \`\`\`text Check adequacy: ${ADEQUACY_LOWER} A suite or input constructed only to evade the check is CARRY, discharged by the Phase 4.5 reviewer. Do not block on a residual the plan states.`,
		);
		expect(install).toContain(
			'progress: closed=<list> narrowed=<list> widened=<list> reopened=<list> new=<list> new_on_unchanged=<list> open=<n> blocking_checks=<list>',
		);
		expect(install).toContain(
			'the plan critic gets both only from the dispatch template in `references/critic-gate.md`, which carries them on every dispatch even when the host prompt is stale',
		);
	});
});

describe('host-neutral naming', () => {
	test('the touched references name no ZCode-only agent outside an "in ZCode" clause', () => {
		for (const text of [gate, checks, evidence, intake, install, prTemplate]) {
			expect(hostNeutralViolations(text)).toEqual([]);
		}
	});
});
