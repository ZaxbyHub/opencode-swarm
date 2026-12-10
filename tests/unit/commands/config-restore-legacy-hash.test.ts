import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { restoreFromBackup } from '../../../src/services/config-doctor.js';
import {
	type ConfigRestoreFixture,
	createConfigRestoreFixture,
	runHumanConfigRestoreCli,
	validConfigContent,
} from '../../helpers/config-restore-fixture.js';

let fixture: ConfigRestoreFixture;
let previousDebug: string | undefined;

beforeEach(() => {
	fixture = createConfigRestoreFixture();
	previousDebug = process.env.OPENCODE_SWARM_DEBUG;
	process.env.OPENCODE_SWARM_DEBUG = '1';
});

afterEach(() => {
	if (previousDebug === undefined) {
		delete process.env.OPENCODE_SWARM_DEBUG;
	} else {
		process.env.OPENCODE_SWARM_DEBUG = previousDebug;
	}
	fixture.cleanup();
});

describe('config restore hash formats (issue #3928 AC8)', () => {
	test('new command refuses numeric legacy hashes while helper compatibility remains explicit', async () => {
		const currentConfig = validConfigContent({ max_iterations: 4 });
		const legacyContent = validConfigContent({ max_iterations: 9 });
		fixture.writeProjectConfig(currentConfig);
		const legacyBackup = fixture.writeBackup({
			createdAt: 700,
			content: legacyContent,
			contentHash: '123456789',
		});
		const beforeSwarm = fixture.snapshotSwarm();
		const refusal = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			'config-backup-700.json',
		]);

		expect(refusal.stdout + refusal.stderr).toContain('SHA-256');
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(currentConfig);
		expect(fixture.snapshotSwarm()).toEqual(beforeSwarm);

		const logs: string[] = [];
		const originalLog = console.log;
		console.log = (...values: unknown[]) => {
			logs.push(values.map((value) => String(value)).join(' '));
		};
		try {
			expect(restoreFromBackup(legacyBackup, fixture.directory)).toBe(
				fixture.projectConfigPath,
			);
		} finally {
			console.log = originalLog;
		}
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(legacyContent);
		expect(logs.join('\n')).toContain('legacy numeric hash');
	});

	test('valid SHA-256 restore does not emit the legacy-hash warning', () => {
		const currentConfig = validConfigContent({ max_iterations: 4 });
		const restoredConfig = validConfigContent({ max_iterations: 8 });
		fixture.writeProjectConfig(currentConfig);
		const shaBackup = fixture.writeBackup({
			createdAt: 800,
			content: restoredConfig,
		});
		const logs: string[] = [];
		const originalLog = console.log;
		console.log = (...values: unknown[]) => {
			logs.push(values.map((value) => String(value)).join(' '));
		};
		try {
			expect(restoreFromBackup(shaBackup, fixture.directory)).toBe(
				fixture.projectConfigPath,
			);
		} finally {
			console.log = originalLog;
		}
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(
			restoredConfig,
		);
		expect(logs.join('\n')).not.toContain('legacy numeric hash');
	});
});
