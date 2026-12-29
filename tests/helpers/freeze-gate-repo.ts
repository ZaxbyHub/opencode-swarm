import { envWithoutGitRedirects } from './hermetic-git-env';

/** Real throwaway git history for the freeze-gate fixtures. */
export function gitOut(cwd: string, args: string[], stdin?: string): string {
	const r = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		env: envWithoutGitRedirects(),
		stdin: stdin === undefined ? 'ignore' : Buffer.from(stdin),
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	if (r.exitCode !== 0) {
		throw new Error(
			`git ${args.join(' ')} exited ${r.exitCode}: ${r.stderr.toString()}`,
		);
	}
	return r.stdout.toString().trim();
}

/** Two empty base commits: a freeze row needs a base the gate can check out. */
export function initFreezeRepo(root: string): { base: string; base2: string } {
	gitOut(root, ['init', '-q']);
	gitOut(root, ['config', 'maintenance.auto', 'false']);
	const commit = (message: string) => {
		gitOut(root, [
			'-c',
			'user.email=gate@test',
			'-c',
			'user.name=gate',
			'commit',
			'-q',
			'--allow-empty',
			'-m',
			message,
		]);
		return gitOut(root, ['rev-parse', 'HEAD']);
	};
	return { base: commit('base'), base2: commit('base2') };
}
