import {
	CONFIG_BACKUP_BASENAME,
	restoreProjectConfigBackup,
} from '../services/config-doctor';
import type { CommandResult } from './registry';

export async function handleConfigRestoreCommand(
	directory: string,
	args: string[],
): CommandResult {
	const [backup] = args;
	if (args.length !== 1 || !backup || !CONFIG_BACKUP_BASENAME.test(backup)) {
		return {
			ok: false,
			exitCode: 2,
			text: 'Usage: /swarm config restore <config-backup-<digits>.json>',
		};
	}
	const result = await restoreProjectConfigBackup(directory, backup);
	if (result.ok) {
		return [
			`Restored project config: ${result.configPath}`,
			`Pre-restore backup: ${result.backupPath}`,
			'Restart OpenCode to load the restored configuration.',
			'/swarm close cleans up config backups.',
		].join('\n');
	}
	return {
		ok: false,
		text: result.backupPath
			? `${result.error}\nPre-restore backup: ${result.backupPath}`
			: result.error,
	};
}
