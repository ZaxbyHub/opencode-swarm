import type { spawn as nodeSpawn } from 'node:child_process';

const MAX_RESPAWNS = 2;

/**
 * For real git in the reviewer-scope tests. On macOS, `bun test` can emit
 * 'exit' and 'close' before spawn() returns (oven-sh/bun#45483), so no caller
 * can see them. Only such a child is spawned again. CI keeps [ISSUE-…-EVIDENCE]
 * lines also for a passing file.
 */
export function spawnAgainWhenExited(
	spawn: typeof nodeSpawn,
	warn: (line: string) => void = (line) => console.warn(line),
): typeof nodeSpawn {
	return ((
		command: string,
		args: string[],
		options: Parameters<typeof nodeSpawn>[2],
	) => {
		let child = spawn(command, args, options);
		for (let respawn = 0; ; respawn += 1) {
			if (child.exitCode === null && child.signalCode === null) return child;
			const seen = `[ISSUE-3680-EVIDENCE] git ${args.join(' ')} exited before spawn() returned (exitCode=${child.exitCode}, signalCode=${child.signalCode})`;
			if (respawn === MAX_RESPAWNS) {
				warn(`${seen}; respawn limit reached`);
				return child;
			}
			warn(`${seen}; respawn ${respawn + 1}/${MAX_RESPAWNS}`);
			child = spawn(command, args, options);
		}
	}) as typeof nodeSpawn;
}
