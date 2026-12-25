import { expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { _flushForTesting } from '../../../src/hooks/agent-activity';
import { skillPropagationGateBefore } from '../../../src/hooks/skill-propagation-gate';
import { resetSwarmState, swarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const activity = [
	'## Agent Activity',
	'',
	'| Tool | Calls | Success | Failed | Avg Duration |',
	'|------|-------|---------|--------|--------------|',
	'| old-tool | 1 | 1 | 0 | 100ms |',
].join('\n');
const skills =
	'## Available Skills\n  - file:old/SKILL.md - old: A stale skill.';

test.each([
	['activity'],
	['skills'],
] as const)('adjacent legacy sections both migrate when %s refreshes first', async (first) => {
	const directory = canonicalMkdtemp('adjacent-context-');
	resetSwarmState();
	try {
		const skill = join(directory, '.claude', 'skills', 'fixture');
		await mkdir(skill, { recursive: true });
		await writeFile(
			join(skill, 'SKILL.md'),
			'---\nname: fixture\ndescription: Fixture skill.\n---\n',
		);
		await mkdir(join(directory, '.swarm'));
		const context = join(directory, '.swarm', 'context.md');
		const initial =
			first === 'activity' ? [activity, skills] : [skills, activity];
		const prefix = '# User notes\n\n';
		const suffix = '\nKeep this user note.\n';
		await writeFile(context, prefix + initial.join('\n') + suffix);

		async function refreshActivity(): Promise<void> {
			swarmState.toolAggregates.set('current-tool', {
				tool: 'current-tool',
				count: 2,
				successCount: 1,
				failureCount: 1,
				totalDuration: 800,
			});
			swarmState.pendingEvents = 1;
			await _flushForTesting(directory);
		}

		async function refreshSkills(): Promise<void> {
			await skillPropagationGateBefore(
				directory,
				{
					tool: 'Task',
					agent: 'architect',
					sessionID: 'adjacent-context',
					args: {
						subagent_type: 'mega_coder',
						prompt: 'TO coder\nSKILLS: none\nDo work.',
					},
				},
				{ enabled: true },
			);
		}

		const refresh =
			first === 'activity'
				? [refreshActivity, refreshSkills]
				: [refreshSkills, refreshActivity];
		for (const write of refresh) await write();
		const updated = await readFile(context, 'utf8');
		expect(updated).toContain('| current-tool | 2 | 1 | 1 | 400ms |');
		expect(updated).toContain('.claude/skills/fixture/SKILL.md');
		expect(updated).not.toContain('| old-tool |');
		expect(updated).not.toContain('file:old/SKILL.md');
		expect((updated.match(/^## Agent Activity$/gm) ?? []).length).toBe(1);
		expect((updated.match(/^## Available Skills$/gm) ?? []).length).toBe(1);
		expect(updated.startsWith(prefix)).toBe(true);
		expect(updated.endsWith(suffix)).toBe(true);
		for (const write of refresh) await write();
		expect(await readFile(context, 'utf8')).toBe(updated);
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
