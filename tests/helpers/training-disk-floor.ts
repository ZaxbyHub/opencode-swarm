import { afterEach, beforeEach } from 'bun:test';
import { TRAINING_DISK_FLOOR_BYTES } from '../../src/training/disk.js';
import { _internals as vaultInternals } from '../../src/training/vault.js';

/**
 * Keep positive vault-write fixtures independent of the runner's free space.
 * This stubs only the host-volume preflight; consent, quotas, and the real
 * append remain exercised. Disk-floor rejection is covered separately by
 * quotas-disk-pressure-2486.test.ts with an explicit failing seam.
 */
export function useHealthyTrainingDiskFloor(): void {
	let original = vaultInternals.statfsCheck;
	beforeEach(() => {
		original = vaultInternals.statfsCheck;
		vaultInternals.statfsCheck = () => ({
			ok: true,
			freeBytes: Number.MAX_SAFE_INTEGER,
			floorBytes: TRAINING_DISK_FLOOR_BYTES,
		});
	});
	afterEach(() => {
		vaultInternals.statfsCheck = original;
	});
}
