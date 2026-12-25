import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	_internals,
	skillPropagationGateBefore,
} from '../../../src/hooks/skill-propagation-gate';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

test('skill refresh preserves a context note published by another process', async () => {
	const directory = canonicalMkdtemp('skills-race-');
	const contextPath = path.join(directory, '.swarm', 'context.md');
	const skillPath = path.join(
		directory,
		'.claude',
		'skills',
		'race-fixture',
		'SKILL.md',
	);
	const originalRead = _internals.readFileSync;
	let publisherStatus: number | null | undefined;
	let publisherError: Error | undefined;
	let intercepted = false;
	try {
		fs.mkdirSync(path.dirname(contextPath), { recursive: true });
		fs.mkdirSync(path.dirname(skillPath), { recursive: true });
		fs.writeFileSync(
			skillPath,
			'---\nname: race-fixture\ndescription: Race fixture skill.\n---\n',
		);
		fs.writeFileSync(
			contextPath,
			'# Context\n\n<!-- opencode-swarm:context:skills:start -->\n## Available Skills\nobsolete-skill\n<!-- opencode-swarm:context:skills:end -->\n',
		);

		// Return the already-read bytes only after a separate process has appended
		// its note. This forces the lost-update window without relying on timing.
		_internals.readFileSync = ((...args: Parameters<typeof originalRead>) => {
			const content = originalRead(...args);
			if (!intercepted && String(args[0]) === contextPath) {
				intercepted = true;
				const child = spawnSync(
					process.execPath,
					[
						'-e',
						"require('node:fs').appendFileSync(process.argv[1], '\\n## Concurrent Note\\n\\npublished by another process\\n')",
						contextPath,
					],
					{ cwd: directory, stdio: 'ignore', timeout: 10_000 },
				);
				publisherStatus = child.status;
				publisherError = child.error;
			}
			return content;
		}) as typeof originalRead;

		await skillPropagationGateBefore(
			directory,
			{
				tool: 'Task',
				agent: 'architect',
				sessionID: 'skills-race',
				args: { subagent_type: 'coder', prompt: 'SKILLS: none\nDo work.' },
			},
			{ enabled: true },
		);

		expect(intercepted).toBe(true);
		expect(publisherError).toBeUndefined();
		expect(publisherStatus).toBe(0);
		const context = fs.readFileSync(contextPath, 'utf-8');
		expect(context).toContain('published by another process');
		expect(context).toContain('race-fixture');
		expect(context).not.toContain('obsolete-skill');
	} finally {
		_internals.readFileSync = originalRead;
		fs.rmSync(directory, { recursive: true, force: true });
	}
});
