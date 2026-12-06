import { describe, expect, test } from 'bun:test';
import { readRepoFile as read, sectionFlat as section } from './skill-text';

describe('issue #3960 AC4 — independent check-author tier and trace recording', () => {
	const skill = read('.opencode/skills/issue-tracer/SKILL.md');
	const phase25 = section(
		skill,
		'### Phase 2.5: Acceptance Checks and Red Checkpoint',
	);
	const phase2 = section(skill, '### Phase 2: Reproduction and Localization');
	const acceptanceChecks = section(
		read('.opencode/skills/issue-tracer/references/acceptance-checks.md'),
		'## Test-author context (roles only)',
	);

	test('issue-tracer Phase 2.5 requires an independent strongest-tier check author off the implementer model and records it in the trace', () => {
		expect(phase25).toContain(
			"select an independent check author whose model is not the implementer's model",
		);
		expect(phase25).toContain(
			'whose tier is the strongest tier available to the session (a stated rule, not a cost default)',
		);
		expect(phase25).toContain(
			"record the author's agent type and model in the trace",
		);
		expect(phase25).not.toContain('Check authoring is mechanical');
		expect(phase25).not.toContain('lowest-cost tier');
	});

	test('issue-tracer Phase 2.5 gives the single-model session a disclosed fallback or BLOCKED', () => {
		expect(phase25).toContain('(trace tiers M/L required, S optional)');
		expect(phase25).toContain(
			"When every routable author runs the implementer's model, use a disclosed fresh-context author on that model or report `BLOCKED`.",
		);
	});

	test('acceptance-checks reference reconciles with Phase 2.5 and drops the lowest-cost default', () => {
		expect(acceptanceChecks).toContain(
			"Select an independent check author whose model is not the implementer's model",
		);
		expect(acceptanceChecks).toContain(
			'whose tier is the strongest tier available to the session',
		);
		expect(acceptanceChecks).toContain(
			'stated selection rule rather than a lowest-cost default',
		);
		expect(acceptanceChecks).toContain(
			"Record the check author's agent type and model in the trace",
		);
		expect(acceptanceChecks).not.toContain('Check authoring is mechanical');
		expect(acceptanceChecks).not.toContain('route it to the runner');
		expect(acceptanceChecks).toContain(
			'(in `02-reproduction.md`; `state.md` keeps its fixed key schema)',
		);
		expect(acceptanceChecks).toContain(
			"every routable author runs the implementer's model, use a fresh-context author on that model and disclose it, or report `BLOCKED`",
		);
	});

	test('leaves Phase 2 explorer lowest-cost guidance intact', () => {
		expect(phase2).toContain(
			"Use the runner's lowest-cost tier that can plausibly succeed for this breadth work",
		);
		expect(phase2).toContain(
			'reserve the strongest independent tier for the critic, reviewer, and Phase 2.5 check-author roles',
		);
	});
});
