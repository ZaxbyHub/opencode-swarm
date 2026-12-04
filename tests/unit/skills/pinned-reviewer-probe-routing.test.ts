import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();

function read(rel: string): string {
	return readFileSync(join(ROOT, rel), 'utf8');
}

function section(text: string, heading: string): string {
	const lines = text.split(/\r?\n/);
	const start = lines.indexOf(heading);
	if (start === -1) throw new Error(`heading not found: ${heading}`);
	const level = heading.match(/^#+/)?.[0].length ?? 0;
	let inFence = false;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		if (/^```/.test(lines[i])) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const match = lines[i].match(/^(#+) /);
		if (match && match[1].length <= level) {
			end = i;
			break;
		}
	}
	return lines.slice(start, end).join('\n').replace(/\s+/g, ' ');
}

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
		expect(phase45).toContain('`BLOCKED`');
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
		expect(phase45).toContain('`BLOCKED`');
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
			'.opencode/skills/swarm-pr-review/references/probe-provenance.md',
		);
		expect(stageB).toContain('`BLOCKED`');
		expect(stageB).toContain('no approved executor or complete receipt exists');
		expect(stageB).not.toContain(
			'independently designs and runs the falsification probe',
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
	});
});
