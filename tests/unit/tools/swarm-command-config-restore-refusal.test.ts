import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { ToolContext } from '@opencode-ai/plugin';
import { createSwarmCommandTool } from '../../../src/tools/swarm-command.js';
import {
	type ConfigRestoreFixture,
	createConfigRestoreFixture,
	validConfigContent,
} from '../../helpers/config-restore-fixture.js';

let fixture: ConfigRestoreFixture;

beforeEach(() => {
	fixture = createConfigRestoreFixture();
	fixture.writeProjectConfig(validConfigContent({ max_iterations: 4 }));
});

afterEach(() => {
	fixture.cleanup();
});

describe('swarm_command config restore refusal (issue #3928 AC2)', () => {
	test('refuses both compound and split argument forms before file effects', async () => {
		const backupPath = fixture.writeBackup();
		const backupName = backupPath.split(/[\\/]/).at(-1);
		if (!backupName) throw new Error('fixture backup has no basename');
		const beforeProjectContents = readFileSync(
			fixture.projectConfigPath,
			'utf8',
		);
		const beforeSwarm = fixture.snapshotSwarm();
		const tool = createSwarmCommandTool({});
		const context = {
			directory: fixture.directory,
			sessionID: 'config-restore-policy-test',
		} as unknown as ToolContext;

		for (const invocation of [
			{ command: 'config restore', args: [backupName] },
			{ command: 'config', args: ['restore', backupName] },
		]) {
			const result = await tool.execute(invocation, context);
			expect(String(result)).toContain('human-only');
			expect(fixture.snapshotSwarm()).toEqual(beforeSwarm);
			expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(
				beforeProjectContents,
			);
		}
	});
	test('does not route config doctor arguments to restore', async () => {
		const backup = fixture.writeBackup();
		const name = backup.split(/[\\/]/).at(-1);
		if (!name) throw new Error('fixture backup has no basename');
		const before = fixture.snapshotSwarm();
		const current = readFileSync(fixture.projectConfigPath, 'utf8');
		const tool = createSwarmCommandTool({});
		await tool.execute({ command: 'config doctor', args: ['restore', name] }, {
			directory: fixture.directory,
			sessionID: 'config-doctor-restore-test',
		} as unknown as ToolContext);
		expect(fixture.snapshotSwarm()).toEqual(before);
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(current);
	});
});
