import { expect, test } from 'bun:test';
import { spawn } from 'node:child_process';

// Split from external-tool-runner.test.ts (FR-006 500-line cap).
test.skipIf(process.platform === 'win32')(
	'POSIX cancellation is driven by an observable signal, not a platform-specific exit field',
	async () => {
		const command = process.execPath;
		const script = `const timer=setTimeout(()=>process.exit(0),30000);process.on('SIGTERM',()=>{clearTimeout(timer);console.log('received-sigterm');process.exit(0)});console.log('ready')`;
		const child = spawn(command, ['-e', script], {
			stdio: ['ignore', 'pipe', 'inherit'],
		});
		try {
			await new Promise((resolve, reject) => {
				child.once('error', reject);
				child.stdout.once('data', resolve);
			});
			child.kill('SIGTERM');
			const output = await new Promise<string>((resolve, reject) => {
				let value = '';
				child.stdout.on('data', (chunk) => {
					value += chunk;
				});
				child.once('error', reject);
				child.once('close', () => resolve(value));
			});
			expect(output).toContain('received-sigterm');
		} finally {
			if (child.exitCode === null && child.signalCode === null)
				child.kill('SIGKILL');
		}
	},
);
