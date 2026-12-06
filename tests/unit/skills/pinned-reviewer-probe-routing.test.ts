import { describe, expect, test } from 'bun:test';
import { readRepoFile as read, sectionFlat as section } from './skill-text';

describe('issue #3960 AC1 — pinned read-only reviewer and test-engineer probe routing', () => {
	test('issue-tracer Phase 4.5 routes pinned read-only reviewer probes through an isolated executor and receipt', () => {
		const phase45 = section(
			read('.opencode/skills/issue-tracer/SKILL.md'),
			'### Phase 4.5: Independent Implementation Review',
		);
		expect(phase45).toContain('pinned read-only lane');
		expect(phase45).toContain('authorized isolated executor');
		expect(phase45).toContain('runner receipt');
		expect(phase45).toContain('instead of executing reviewed code itself');
		expect(phase45).toContain(
			'../swarm-pr-review/references/probe-provenance.md',
		);
		expect(phase45).toContain(
			'marking the claim `BLOCKED` when no approved executor or no complete receipt exists',
		);
		expect(phase45).not.toContain('independently re-runs every check');
	});

	test('issue-tracer critic-gate Phase 4.5 routes pinned read-only repro-check runs through an isolated executor and keeps ## Independently re-run', () => {
		const raw = read('.opencode/skills/issue-tracer/references/critic-gate.md');
		const phase45 = section(raw, '## Implementation Review (Phase 4.5)');
		expect(raw).toContain('\n## Independently re-run\n');
		expect(phase45).toContain('pinned read-only reviewer');
		expect(phase45).toContain('never execute reviewed code in the');
		expect(phase45).toContain('authorized isolated executor');
		expect(phase45).toContain('runner receipt');
		expect(phase45).toContain('runner-originated receipt');
		expect(phase45).toContain(
			'../../swarm-pr-review/references/probe-provenance.md',
		);
		// Each of the three routing clauses is pinned on its own: a section-wide
		// `BLOCKED` match is already satisfied by the Verdict Semantics bullet.
		expect(phase45).toContain(
			'request the run from an authorized isolated executor and adjudicate the runner receipt per `../../swarm-pr-review/references/probe-provenance.md`, or report `BLOCKED` if no isolated runner or complete receipt exists',
		);
		expect(phase45).toContain(
			'request the `repro-check.sh run` execution from an authorized isolated executor and cite the runner receipt (per `../../swarm-pr-review/references/probe-provenance.md`), or report `BLOCKED` if no isolated runner or complete receipt exists',
		);
		expect(phase45).toContain(
			'the runner-originated receipt from an authorized isolated executor (or BLOCKED if no isolated runner or complete receipt exists)',
		);
		expect(phase45).toContain(
			'neither executes reviewed code and both stay in-lane',
		);
		expect(phase45).not.toContain(
			'independently re-run every acceptance check yourself',
		);
	});

	test('swarm-pr-feedback Stage B routes read-only reviewer and test_engineer probes through an isolated executor and receipt', () => {
		const stageB = section(
			read('.opencode/skills/swarm-pr-feedback/SKILL.md'),
			'### Stage B — reviewer + test_engineer (mandatory after Stage A passes)',
		);
		expect(stageB).toContain('Pinned read-only reviewers');
		expect(stageB).toContain('read-only gate lane');
		expect(stageB).toContain('never execute reviewed code');
		expect(stageB).toContain('authorized isolated executor');
		expect(stageB).toContain('adjudicate the runner receipt');
		expect(stageB).toContain(
			'per `../swarm-pr-review/references/probe-provenance.md`',
		);
		expect(stageB).toContain(
			'Mark `BLOCKED` when no approved executor or complete receipt exists; return `FAIL` with the exact requested probe only when a missing test must be authored',
		);
		expect(stageB).toContain(
			'A `BLOCKED` for a missing executor or receipt is environmental and code edits cannot clear it: surface it to the user as `NEEDS_USER_DECISION` instead of restarting.',
		);
		expect(stageB).toContain(
			'Validates each fix on the current diff against the feedback item it closes. Verdict per item: APPROVE / NEEDS_REVISION / BLOCKED.',
		);
		expect(stageB).toContain('Verdict per item: PASS / FAIL / BLOCKED.');
		expect(stageB).not.toContain(
			'independently designs and runs the falsification probe',
		);
	});

	test('environmental BLOCKED (no executor or receipt) exits to the user instead of a revision loop', () => {
		const feedback = read('.opencode/skills/swarm-pr-feedback/SKILL.md');
		const row = feedback
			.split(/\r?\n/)
			.find((line) => line.startsWith('| `NEEDS_USER_DECISION` |'));
		expect(row).toContain(
			'or an environmental Stage B `BLOCKED` (no approved executor or complete runner receipt) that code edits cannot clear; that reason never counts as a no-change classification.',
		);
		expect(
			section(
				read('.opencode/skills/issue-tracer/SKILL.md'),
				'## Escalation Triggers',
			),
		).toContain(
			'Phase 4.5 returns `BLOCKED` for a missing approved executor or complete runner receipt (straight to the user, no consult)',
		);
		const revision = section(
			read('.opencode/skills/issue-tracer/references/critic-gate.md'),
			'## Implementation Review (Phase 4.5)',
		);
		expect(revision).toContain(
			'A `BLOCKED` for a missing approved executor or complete runner receipt is environmental and code edits cannot clear it: escalate it to the user instead of starting a revision cycle.',
		);
	});

	test('probe-provenance defines the shared executor-mediated route and BLOCKED rule for pinned read-only lanes', () => {
		const route = section(
			read('.opencode/skills/swarm-pr-review/references/probe-provenance.md'),
			'## Runner-mediated probe receipt (pinned read-only lanes)',
		);
		expect(route).toContain('`issue-tracer` Phase 4.5');
		expect(route).toContain('`swarm-pr-feedback` Stage B');
		expect(route).toContain('pinned read-only reviewer');
		expect(route).toContain('read-only test-engineer lane');
		expect(route).toContain('does not execute reviewed code itself');
		expect(route).toContain('authorized isolated executor');
		expect(route).toContain('runner-originated receipt');
		expect(route).toContain('mark the claim `BLOCKED`');
		expect(route).toContain(
			'Class (c) reviewer-executed probes are not available to a pinned read-only lane',
		);
		expect(route).toContain(
			'is never the implementer or producer of the change under review',
		);
		expect(route).toContain(
			"The lane takes the receipt from the runner directly, not relayed through the producer's packet.",
		);
		expect(route).toContain(
			'A complete receipt whose `revision`, `command`, `cwd`, or `inputs` differ from the Probe request is uncertified in the same way.',
		);
	});
});
