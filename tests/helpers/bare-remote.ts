/**
 * A local bare push target for a fixture. git does not pass `.env.test` config to
 * the receiving side of a push, so auto gc is turned off in the repository.
 */
export function initBareRemote(
	git: (cwd: string, ...args: string[]) => unknown,
	cwd: string,
	bare: string,
): void {
	git(cwd, 'init', '-q', '--bare', '-b', 'main', bare);
	// `--git-dir`: discovery from inside a bare repo fails under
	// safe.bareRepository=explicit.
	git(cwd, '--git-dir', bare, 'config', 'receive.autogc', 'false');
}
