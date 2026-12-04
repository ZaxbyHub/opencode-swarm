import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const SKILL_PATH = '.opencode/skills/swarm-implement/SKILL.md';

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
	return lines.slice(start, end).join('\n').replace(/\s+/g, ' ');
}

describe('issue #3960 AC3 — swarm-implement scope fallback when declare_scope is unavailable', () => {
	const phase3 = section(
		readFileSync(join(ROOT, SKILL_PATH), 'utf8'),
		'### Phase 3 - Implement in scoped units',
	);

	test('gates declare_scope on runtime availability rather than requiring it unconditionally', () => {
		expect(phase3).toContain(
			'When the runtime exposes `declare_scope`, call `declare_scope({ taskId, files, replace_existing: true })` before every coder or test-engineer delegation (and before every retry)',
		);
		expect(phase3).not.toContain(
			'**`declare_scope` discipline.** Before every coder or test-engineer delegation',
		);
	});

	test('defines native scope fallback, exact allowed files and non-goals, and mechanical diff verification', () => {
		expect(phase3).toContain('In runtimes without `declare_scope`');
		expect(phase3).toContain("use the host's native scope mechanism");
		expect(phase3).toContain(
			'specify exact allowed files and non-goals in the delegation prompt',
		);
		expect(phase3).toContain('mechanically verify the resulting diff');
		expect(phase3).toContain(
			'Never bypass an available scope controller merely to reduce ceremony',
		);
	});
});
