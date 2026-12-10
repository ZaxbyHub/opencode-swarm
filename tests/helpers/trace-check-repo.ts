import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalMkdtemp } from './tmpdir';

/**
 * Shared-fixture helper for the trace-check.sh test files.
 *
 * Each case used to `git init` + commit a fresh repo (about 7 git spawns, the
 * dominant cost on the Windows unit shard) before running one trace-check.sh
 * pass. The repo is identical for every case, so it is built once per file and
 * only the git-ignored trace directory (`.agents/issue-traces/issue-1`) is
 * recreated empty per case via `freshTraceDir()`. Cases therefore cannot see
 * each other's artifacts.
 */
export interface TraceRepo {
	worktree: string;
	head: string;
	tree: string;
	/** Removes and recreates an empty `issue-1` trace dir (with `repro/`). */
	freshTraceDir(): string;
	/** Removes the whole fixture repo. */
	dispose(): void;
}

function git(cwd: string, ...args: string[]) {
	const p = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 60_000,
	});
	if (p.exitCode === null)
		throw new Error(`git ${args.join(' ')} was killed (timeout or signal)`);
	if (p.exitCode !== 0) throw new Error(p.stderr.toString());
	return p.stdout.toString().trim();
}

export function createTraceRepo(prefix: string): TraceRepo {
	const worktree = canonicalMkdtemp(prefix);
	git(worktree, 'init', '-q', '-b', 'main');
	git(worktree, 'config', 'user.email', 'trace@example.invalid');
	git(worktree, 'config', 'user.name', 'Trace');
	fs.writeFileSync(path.join(worktree, 'subject.txt'), 'base\n');
	git(worktree, 'add', '-A');
	git(worktree, 'commit', '-q', '-m', 'base');
	fs.mkdirSync(path.join(worktree, '.git/info'), { recursive: true });
	fs.appendFileSync(
		path.join(worktree, '.git/info/exclude'),
		'.agents/issue-traces/\n',
	);
	const head = git(worktree, 'rev-parse', 'HEAD');
	const tree = git(worktree, 'rev-parse', 'HEAD^{tree}');
	const dir = path.join(worktree, '.agents/issue-traces/issue-1');
	return {
		worktree,
		head,
		tree,
		freshTraceDir() {
			fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
			fs.mkdirSync(path.join(dir, 'repro'), { recursive: true });
			return dir;
		},
		dispose() {
			fs.rmSync(worktree, { recursive: true, force: true, maxRetries: 5 });
		},
	};
}
