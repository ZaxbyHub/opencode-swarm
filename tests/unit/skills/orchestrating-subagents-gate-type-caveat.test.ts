import { describe, expect, test } from 'bun:test';
import { readRepoFile as read, section } from './skill-text';

const SKILL = '.opencode/skills/orchestrating-subagents/SKILL.md';
const DENIED = '`general`, `general-purpose`, `explore`, or `Explore`';

describe('orchestrating-subagents — issue-tracer 3.1.0 gate-type caveat', () => {
	const roleSection = section(read(SKILL), '## Role → tier mapping');
	const rows = roleSection.split(/\r?\n/);
	const agentTypeCell = (prefix: string): string => {
		const row = rows.find((line) => line.startsWith(prefix));
		expect(row).toBeDefined();
		// Cells: ['', role, agent type, model/effort, rationale, ''].
		return (row ?? '').split('|').map((cell) => cell.trim())[2] ?? '';
	};

	test.each([
		['| Plan critic (Phase 3) |'],
		['| Critic (final challenge) |'],
		['| Counsel |'],
	])('%s row forbids general-family types under 3.1.0', (prefix) => {
		const cell = agentTypeCell(prefix);
		expect(cell).toContain(
			`never ${DENIED} when the consumer is issue-tracer \`3.1.0\` and later`,
		);
		expect(cell).not.toContain('`general-purpose` or `BLOCKED`');
	});

	test('reviewer row and hard rule state the 3.1.0 rejection', () => {
		expect(agentTypeCell('| Reviewer (independent validation) |')).toContain(
			'issue-tracer `3.1.0` and later reject `general`, `general-purpose`, `explore`, and `Explore`; use a disclosed substitute role type there',
		);
		const flat = read(SKILL).replace(/\s+/g, ' ');
		expect(flat).toContain(
			`validator never accepts ${DENIED} as a gate type, so a substitute there must be another dedicated role type`,
		);
		expect(flat).toContain(
			'Issue-tracer `3.1.0` and later gates reject `general-purpose` as a reviewer type',
		);
	});

	test('hard rule keeps gates off the implementer model wherever models are routable', () => {
		const flat = read(SKILL).replace(/\s+/g, ' ');
		expect(flat).toContain(
			"Where the harness routes models per subagent, a gate role never runs on the implementer's model",
		);
		expect(flat).toContain(
			'Where the harness cannot route models per subagent, every role shares the session model; the gate artifact discloses that shared model',
		);
		expect(flat).not.toContain('not from a different model');
		const tracer = read('.opencode/skills/issue-tracer/SKILL.md').replace(
			/\s+/g,
			' ',
		);
		expect(tracer).toContain(
			"never the implementer's model where the runner routes models per subagent; where it cannot, every role shares the session model and the gate artifact discloses that shared model",
		);
	});
});
