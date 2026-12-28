import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { initBareRemote } from '../../helpers/bare-remote';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
	root = canonicalMkdtemp('bare-remote-');
	const globalConfig = path.join(root, 'global.gitconfig');
	// The strictest setting a developer can have for bare repositories.
	writeFileSync(globalConfig, '[safe]\n\tbareRepository = explicit\n');
	env = {
		...envWithoutGitRedirects(),
		GIT_CONFIG_GLOBAL: globalConfig,
		GIT_CONFIG_NOSYSTEM: '1',
	};
});

afterEach(() => {
	removeTreeWithRetry(root);
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync('git', args, {
		cwd,
		env,
		encoding: 'utf8',
		timeout: 10_000,
		maxBuffer: 256 * 1024,
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true,
	}).trim();
}

test('creates a bare push target with auto gc off in its own config', () => {
	const bare = path.join(root, 'remote.git');

	initBareRemote(git, root, bare);

	const local = ['--git-dir', bare, 'config', '--local', '--get'];
	expect(git(root, ...local, 'receive.autogc')).toBe('false');
	expect(git(root, ...local, 'core.bare')).toBe('true');
	// The setting above is in force: discovery by cwd is refused.
	expect(() => git(bare, 'rev-parse', '--git-dir')).toThrow();
});
