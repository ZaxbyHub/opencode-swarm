import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { PluginConfigSchema } from '../../../src/config/schema.js';
import {
	restoreProjectConfigBackup,
	runConfigDoctorWithFixes,
} from '../../../src/services/config-doctor.js';
import { _internals as atomicWriteInternals } from '../../../src/utils/atomic-write.js';
import {
	type ConfigRestoreFixture,
	createConfigRestoreFixture,
	runHumanConfigRestoreCli,
	validConfigContent,
} from '../../helpers/config-restore-fixture.js';

let fixture: ConfigRestoreFixture;
const current = validConfigContent({ max_iterations: 4 });
const firstConfig = validConfigContent({ max_iterations: 7 });
const secondConfig = validConfigContent({ max_iterations: 9 });

beforeEach(() => {
	fixture = createConfigRestoreFixture();
	fixture.writeProjectConfig(current);
});

afterEach(() => {
	fixture.cleanup();
});

describe('config restore review regressions', () => {
	test('keeps its safety copy when an ordinary doctor backup uses the same clock', async () => {
		const timestamp = 1_700_000_000_000;
		const source = fixture.writeBackup({ createdAt: 12, content: firstConfig });
		const originalNow = Date.now;
		Date.now = () => timestamp;
		try {
			const restored = await restoreProjectConfigBackup(
				fixture.directory,
				path.basename(source),
			);
			expect(restored.ok).toBe(true);
			if (!restored.ok) throw new Error(restored.error);
			const doctor = await runConfigDoctorWithFixes(
				fixture.directory,
				PluginConfigSchema.parse({ max_iterations: 7 }),
				true,
			);
			expect(doctor.backupPath).not.toBe(restored.backupPath);
			if (!doctor.backupPath) throw new Error('Expected Config Doctor backup');
			expect(
				JSON.parse(readFileSync(restored.backupPath, 'utf8')).content,
			).toBe(current);
			expect(JSON.parse(readFileSync(doctor.backupPath, 'utf8')).content).toBe(
				firstConfig,
			);
			const followup = fixture.writeBackup({
				createdAt: 19,
				content: secondConfig,
			});
			const updated = await restoreProjectConfigBackup(
				fixture.directory,
				path.basename(followup),
			);
			expect(updated.ok).toBe(true);
			if (!updated.ok) throw new Error(updated.error);
			expect(updated.backupPath).not.toBe(restored.backupPath);
			expect(
				JSON.parse(readFileSync(restored.backupPath, 'utf8')).content,
			).toBe(current);
			expect(JSON.parse(readFileSync(updated.backupPath, 'utf8')).content).toBe(
				firstConfig,
			);
		} finally {
			Date.now = originalNow;
		}
	});

	test('preserves a config edited while the replacement temp file is prepared', async () => {
		const source = fixture.writeBackup({ createdAt: 15, content: firstConfig });
		const sync = atomicWriteInternals.fsyncSync;
		let edited = false;
		atomicWriteInternals.fsyncSync = (fd) => {
			sync(fd);
			const safetyBackupPublished = fixture
				.snapshotSwarm()
				.some(
					([name]) =>
						name.startsWith('config-backup-') && name !== path.basename(source),
				);
			if (safetyBackupPublished && !edited) {
				fixture.writeProjectConfig(secondConfig);
				edited = true;
			}
		};
		try {
			const result = await restoreProjectConfigBackup(
				fixture.directory,
				path.basename(source),
			);
			expect(edited).toBe(true);
			expect(result.ok).toBe(false);
			if (result.ok || !result.backupPath)
				throw new Error('Expected retained safety backup');
			expect(JSON.parse(readFileSync(result.backupPath, 'utf8')).content).toBe(
				current,
			);
			expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(
				secondConfig,
			);
		} finally {
			atomicWriteInternals.fsyncSync = sync;
		}
	});

	test.skipIf(process.platform === 'win32')(
		'preserves ordinary POSIX mode bits and ownership across replacement',
		async () => {
			chmodSync(fixture.projectConfigPath, 0o664);
			const original = statSync(fixture.projectConfigPath);
			const source = fixture.writeBackup({
				createdAt: 16,
				content: firstConfig,
			});
			const result = await restoreProjectConfigBackup(
				fixture.directory,
				path.basename(source),
			);
			expect(result.ok).toBe(true);
			const replaced = statSync(fixture.projectConfigPath);
			expect(replaced.mode & 0o777).toBe(0o664);
			expect(replaced.uid).toBe(original.uid);
			expect(replaced.gid).toBe(original.gid);
		},
	);

	test.skipIf(process.platform === 'win32')(
		'leaves permission changes made during restore in place',
		async () => {
			chmodSync(fixture.projectConfigPath, 0o664);
			const source = fixture.writeBackup({
				createdAt: 18,
				content: firstConfig,
			});
			const tighten = new Promise<void>((resolve) => {
				setImmediate(() => {
					chmodSync(fixture.projectConfigPath, 0o600);
					resolve();
				});
			});
			const result = await restoreProjectConfigBackup(
				fixture.directory,
				path.basename(source),
			);
			await tighten;
			expect(result.ok).toBe(false);
			expect(statSync(fixture.projectConfigPath).mode & 0o777).toBe(0o600);
			expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(current);
		},
	);

	test('uses a nonzero status when arguments or a selected backup are invalid', async () => {
		const invalidArguments = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
		]);
		const missingBackup = await runHumanConfigRestoreCli(fixture, [
			'config',
			'restore',
			'config-backup-17.json',
		]);
		expect(invalidArguments.exitCode).toBe(2);
		expect(missingBackup.exitCode).toBe(1);
		expect(readFileSync(fixture.projectConfigPath, 'utf8')).toBe(current);
	});
});
