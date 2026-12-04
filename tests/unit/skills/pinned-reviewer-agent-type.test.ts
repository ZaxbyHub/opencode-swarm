import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const OPENCODE_SKILL = '.opencode/skills/orchestrating-subagents/SKILL.md';
const CLAUDE_SKILL = '.claude/skills/orchestrating-subagents/SKILL.md';

function read(rel: string): string {
	return readFileSync(join(ROOT, rel), 'utf8');
}

function section(text: string, heading: string): string {
	const lines = text.split(/\r?\n/);
	const start = lines.indexOf(heading);
	if (start === -1) throw new Error(`heading not found: ${heading}`);
	const level = heading.match(/^#+/)?.[0].length ?? 0;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		const match = lines[i].match(/^(#+) /);
		if (match && match[1].length <= level) {
			end = i;
			break;
		}
	}
	return lines.slice(start, end).join('\n');
}

describe('issue #3960 AC2 — pinned reviewer agent type in orchestrating-subagents', () => {
	const raw = read(OPENCODE_SKILL);
	const roleSection = section(raw, '## Role → tier mapping');
	const flat = roleSection.replace(/\s+/g, ' ');

	test('reviewer table row selects a host-provided pinned reviewer type instead of bare general-purpose', () => {
		const reviewerRow = roleSection
			.split(/\r?\n/)
			.find((line) => line.startsWith('| Reviewer (independent validation) |'));
		expect(reviewerRow).toBeDefined();
		// Cells: ['', role, agent type, model/effort, rationale, ''].
		const cells = (reviewerRow ?? '').split('|').map((cell) => cell.trim());
		const agentType = cells[2] ?? '';
		expect(
			agentType.startsWith("Host's pinned reviewer agent type when provided"),
		).toBe(true);
		expect(agentType).toContain('**fresh context**');
		expect(agentType).toContain(
			'fallback: disclosed fresh-context `general-purpose` or `BLOCKED`',
		);
		expect(cells[3]).toBe('Session (strongest) model; high effort');
	});

	test('defines a pinned reviewer as a read-only lane that routes probes through runner receipts', () => {
		expect(flat).toContain(
			'A pinned reviewer is a read-only lane: it does not edit files or execute reviewed code',
		);
		expect(flat).toContain('runner-mediated receipt contract');
	});

	test('states strongest-model, high-effort, fresh-context requirements and disclosed fallback / BLOCKED rule', () => {
		expect(flat).toContain(
			'when the host provides a pinned reviewer agent type, select that pinned reviewer type rather than `general-purpose`',
		);
		expect(flat).toContain(
			'retaining the strongest-model, high-effort, and **fresh context** requirements',
		);
		expect(flat).toContain(
			'When the pinned reviewer type is missing on the host or does not meet the required strongest-model / high-effort tier',
		);
		expect(flat).toContain(
			'fall back to a **disclosed** fresh-context `general-purpose` reviewer',
		);
		expect(flat).toContain('or return `BLOCKED`');
		expect(flat).toContain('Never silently substitute `general-purpose`');
	});

	test('stays host-neutral and keeps .claude mirror byte-identical', () => {
		expect(raw).not.toContain('swarm-reviewer');
		expect(read(CLAUDE_SKILL)).toBe(raw);
	});
});
