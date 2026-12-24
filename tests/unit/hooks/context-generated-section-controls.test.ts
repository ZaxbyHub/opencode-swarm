import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { _flushForTesting } from '../../../src/hooks/agent-activity';
import { skillPropagationGateBefore } from '../../../src/hooks/skill-propagation-gate';
import { resetSwarmState, swarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const table = (name: string) =>
	[
		'| Tool | Calls | Success | Failed | Avg Duration |',
		'|------|-------|---------|--------|--------------|',
		`| ${name} | 1 | 1 | 0 | 100ms |`,
	].join('\r\n');
const list = (name: string) =>
	`  - file:.claude/skills/${name}/SKILL.md - ${name}: User copy.`;

test('AC4 lookalikes preserve complete user sections and stable boundary bytes', async () => {
	const directory = canonicalMkdtemp('context-controls-');
	resetSwarmState();
	try {
		await mkdir(join(directory, '.swarm'));
		const skillDir = join(directory, '.claude', 'skills', 'fixture');
		await mkdir(skillDir, { recursive: true });
		await writeFile(
			join(skillDir, 'SKILL.md'),
			'---\nname: fixture\ndescription: Fixture skill.\n---\n',
		);
		const target = join(directory, '.swarm', 'context.md');
		const prefix = [
			'# User context',
			'',
			'## Agent Activity Log',
			table('archive-tool'),
			'',
			'## Available Skills Handbook',
			list('handbook'),
			'',
			'```markdown',
			'## Agent Activity',
			'',
			table('backtick-tool'),
			'## Available Skills',
			list('backtick'),
			'```',
			'',
			'~~~markdown',
			'## Agent Activity',
			'',
			table('tilde-tool'),
			'## Available Skills',
			list('tilde'),
			'~~~',
			'',
		].join('\r\n');
		const middle = '\r\nActivity user note.\r\n### More notes\r\n\r\n';
		const suffix = '\r\nSkill user note.\r\n# End\r\n';
		const oldActivity = `## Agent Activity\r\n\r\n${table('old-tool')}`;
		const oldSkills = `## Available Skills\r\n${list('old')}`;
		await writeFile(target, prefix + oldActivity + middle + oldSkills + suffix);

		let first = '';
		for (let iteration = 0; iteration < 2; iteration++) {
			swarmState.toolAggregates.set('current-tool', {
				tool: 'current-tool',
				count: 2,
				successCount: 1,
				failureCount: 1,
				totalDuration: 800,
			});
			swarmState.pendingEvents = 1;
			await _flushForTesting(directory);
			await skillPropagationGateBefore(
				directory,
				{
					tool: 'Task',
					agent: 'architect',
					sessionID: 'context-controls',
					args: {
						subagent_type: 'mega_coder',
						prompt: 'TO coder\nSKILLS: none\nDo work.',
					},
				},
				{ enabled: true },
			);
			const actual = await readFile(target, 'utf8');
			if (!actual.startsWith(prefix))
				throw new Error('AC4 lookalikes: user prefix bytes changed');
			expect(actual).toContain('| current-tool | 2 | 1 | 1 | 400ms |');
			expect(actual).toContain('.claude/skills/fixture/SKILL.md');
			expect(actual).not.toContain('| old-tool |');
			expect(actual).not.toContain('.claude/skills/old/SKILL.md');
			expect(actual.endsWith(suffix)).toBe(true);
			const middleAt = actual.indexOf(middle, prefix.length);
			expect(middleAt).toBeGreaterThanOrEqual(prefix.length);
			expect(actual.indexOf(middle, middleAt + 1)).toBe(-1);
			const activity = actual.slice(prefix.length, middleAt);
			const skills = actual.slice(middleAt + middle.length, -suffix.length);
			// These boundaries contain exactly the owned spans; user separators are
			// already in prefix/middle/suffix, so extra whitespace is a regression.
			expect(activity).toBe(activity.trim());
			expect(skills).toBe(skills.trim());
			expect((activity.match(/^## Agent Activity\r?$/gm) ?? []).length).toBe(1);
			expect((skills.match(/^## Available Skills\r?$/gm) ?? []).length).toBe(1);
			if (iteration === 0) first = actual;
			else expect(actual).toBe(first);
		}
	} finally {
		resetSwarmState();
		await rm(directory, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	}
});
