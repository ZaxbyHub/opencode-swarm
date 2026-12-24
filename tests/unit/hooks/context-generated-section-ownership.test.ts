import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { _flushForTesting } from '../../../src/hooks/agent-activity';
import { skillPropagationGateBefore } from '../../../src/hooks/skill-propagation-gate';
import { resetSwarmState, swarmState } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

let directory: string;
let contextPath: string;

beforeEach(async () => {
	resetSwarmState();
	directory = canonicalMkdtemp('context-ownership-');
	await mkdir(join(directory, '.swarm'));
	contextPath = join(directory, '.swarm', 'context.md');
	const skillDir = join(directory, '.claude', 'skills', 'fixture');
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, 'SKILL.md'),
		'---\nname: fixture\ndescription: Fixture skill.\n---\n',
	);
});

afterEach(async () => {
	resetSwarmState();
	await rm(directory, {
		recursive: true,
		force: true,
		maxRetries: 5,
		retryDelay: 50,
	});
});

const legacyActivity = [
	'## Agent Activity',
	'',
	'| Tool | Calls | Success | Failed | Avg Duration |',
	'|------|-------|---------|--------|--------------|',
	'| old-tool | 1 | 1 | 0 | 100ms |',
].join('\n');
const legacySkills =
	'## Available Skills\n  - file:.claude/skills/old/SKILL.md - old: Old skill.';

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
			sessionID: 'context-ownership',
			args: {
				subagent_type: 'mega_coder',
				prompt:
					'TO coder\ntaskId: fixture\nSKILLS: file:.claude/skills/fixture/SKILL.md\nDo work.',
			},
		},
		{ enabled: true },
	);
}

function preserved(actual: string, fragment: string, signal: string): void {
	if (!actual.includes(fragment)) throw new Error(signal);
}

test('AC1 activity refresh preserves the adjacent note and surrounding bytes', async () => {
	const prefix = '# Context\n\nBefore activity.\n\n';
	const suffix =
		'\nPrivate activity note: keep  two spaces.\n\n## Next\nTail.\n';
	await writeFile(contextPath, prefix + legacyActivity + suffix);
	await refreshActivity();
	const actual = await readFile(contextPath, 'utf8');
	expect(actual).toContain('| current-tool | 2 | 1 | 1 | 400ms |');
	expect(actual).not.toContain('| old-tool |');
	preserved(actual, prefix, 'AC1 activity: prefix bytes changed');
	preserved(actual, suffix, 'AC1 activity: adjacent note bytes lost');
	expect((actual.match(/^## Agent Activity\r?$/gm) ?? []).length).toBe(1);
});

test('AC2 skills refresh preserves the adjacent note and longer heading', async () => {
	const prefix =
		'# Context\n\n## Available Skills Handbook\nUser handbook.\n\n';
	const suffix = '\nPrivate skill note: keep  two spaces.\n\n## Next\nTail.\n';
	await writeFile(contextPath, prefix + legacySkills + suffix);
	await refreshSkills();
	const actual = await readFile(contextPath, 'utf8');
	expect(actual).toContain('.claude/skills/fixture/SKILL.md');
	preserved(actual, prefix, 'AC2 skills: longer heading bytes changed');
	preserved(actual, suffix, 'AC2 skills: adjacent note bytes lost');
	expect(actual).not.toContain('.claude/skills/old/SKILL.md');
	expect((actual.match(/^## Available Skills\r?$/gm) ?? []).length).toBe(1);
});

test('AC3 repeated refreshes preserve fenced lookalikes and mixed line endings', async () => {
	const prefix =
		'# User heading\r\n\r\n```markdown\r\n## Agent Activity\r\n## Available Skills\r\n```\r\n\r\n';
	const middle =
		'\r\nActivity note.\r\n### User subheading\r\nMixed LF follows.\n\n';
	const suffix = '\nSkill note.\n# User ending\r\nTail.\r\n';
	await writeFile(
		contextPath,
		prefix +
			legacyActivity.replace(/\n/g, '\r\n') +
			middle +
			legacySkills +
			suffix,
	);
	for (let i = 0; i < 2; i++) {
		await refreshActivity();
		await refreshSkills();
		const actual = await readFile(contextPath, 'utf8');
		expect(actual).toContain('| current-tool | 2 | 1 | 1 | 400ms |');
		expect(actual).toContain('.claude/skills/fixture/SKILL.md');
		preserved(actual, prefix, 'AC3 repeated: fenced prefix bytes changed');
		preserved(actual, middle, 'AC3 repeated: activity note bytes lost');
		preserved(actual, suffix, 'AC3 repeated: skill note bytes lost');
		// Each heading occurs once in the fence and once in generated output.
		expect((actual.match(/^## Agent Activity\r?$/gm) ?? []).length).toBe(2);
		expect((actual.match(/^## Available Skills\r?$/gm) ?? []).length).toBe(2);
	}
});
