/**
 * #4220 AC8, spawn-site guard: every call in `src` that starts a process
 * either carries `agentChildEnvOverrides` or has an entry below with the
 * reason it need not. Unmarked calls are red at base and green after the fix.
 *
 * WHEN THIS FAILS for a call you added or changed, do one of two things:
 * - put the mark at the call, for example
 *   `envOverrides: agentChildEnvOverrides()`, or in an options or `env` variable
 *   declared in the same function (a module constant or another function's
 *   result does not count); or
 * - add an entry to `READ_ONLY` with a short true reason, if nothing the call
 *   starts can run project code. A git command that reads the index (`status`,
 *   `diff`, `blame`, `ls-files`, `check-ignore`, `show` or `cat-file` of
 *   `:path`) can start `core.fsmonitor`, and one that shows a commit (`log`)
 *   can start `gpg.program`, so they need the mark. A helper that serves both
 *   kinds needs it too.
 *
 * The rules and their limits are in `tests/helpers/spawn-sites-4220.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import {
	analyzeSpawnSites,
	MARK,
	type SpawnCall,
} from '../../helpers/spawn-sites-4220';

const ROOT = path.resolve(import.meta.dir, '../../..');

interface Entry {
	why: string;
	/** Unmarked calls the entry covers in that function. Default 1. */
	calls?: number;
	/** Cover only the calls whose arguments hold this word. */
	word?: string;
}

/** Keyed by `file#function`. */
const READ_ONLY: Record<string, Entry> = {
	'src/background/workspace-snapshot.ts#readGitTextAtRevision': {
		why: 'git show of a blob',
	},
	'src/build/discovery.ts#isCommandAvailable': { why: 'which/where lookup' },
	'src/commands/_shared/url-security.ts#spawnSync': {
		why: 'wrapper whose one caller reads the origin URL',
	},
	'src/commands/_shared/url-security.ts#detectGitRemote': {
		why: 'git remote get-url',
	},
	'src/epic/cochange-source.ts#readGitHead': { why: 'git rev-parse' },
	'src/harness/source-candidate.ts#runGitCommand': {
		why: 'callers pass rev-parse and ls-tree',
	},
	'src/harness/source-candidate.ts#runGitBinaryCommand': {
		why: 'callers pass show of a blob',
	},
	'src/hooks/delegation-gate/worktree-isolation.ts#preProvisionCollisionCheck':
		{ why: 'git worktree list' },
	'src/hooks/delegation-gate/worktree-isolation.ts#runRecoveryGit': {
		why: 'callers pass merge-base and rev-parse',
	},
	'src/hooks/delegation-gate/worktree-isolation.ts#preserveBackgroundWorktreeOwnershipForCallId':
		{ why: 'git rev-parse', word: 'rev-parse' },
	'src/hooks/delegation-gate/worktree-isolation.ts#preserveDirtyWorktreeForCallId':
		{ why: 'git rev-parse', word: 'rev-parse' },
	'src/hooks/delegation-gate/worktree-isolation.ts#preserveDirtyWorktreeAtPath':
		{ why: 'git rev-parse', word: 'rev-parse' },
	'src/hooks/delegation-gate/worktree-ownership-tag.ts#scanBackgroundWorktreeOwnershipTagsForRecovery':
		{ why: 'git for-each-ref' },
	'src/hooks/diff-scope.ts#getLatestCommitShortSha': { why: 'git rev-parse' },
	'src/hooks/guardrails/file-authority.ts#getLinkedGitWorktrees': {
		why: 'git worktree list',
	},
	'src/hooks/review-receipt-scope.ts#runBoundedGit': {
		why: 'callers pass rev-parse, symbolic-ref and show-ref',
	},
	'src/hooks/semantic-diff-injection.ts#execGit': {
		why: 'callers pass cat-file and show of a blob',
	},
	'src/knowledge/cohort-identity.ts#runGit': {
		why: 'callers pass remote get-url and rev-parse',
	},
	'src/knowledge/identity.ts#deriveProjectHash': { why: 'git remote get-url' },
	'src/knowledge/identity.ts#getGitRemoteUrl': { why: 'git remote get-url' },
	'src/parallel/review-router.ts#computeSemanticClassifications': {
		why: 'git show of a blob',
	},
	'src/plan/auto-checkpoint.ts#resolveHead': { why: 'git rev-parse' },
	'src/sandbox/capability-probe.ts#runBoundedSync': {
		why: 'fixed sandbox probes',
	},
	'src/sandbox/capability-probe.ts#withProbeTimeout': {
		why: 'version and fixed sandbox probes',
	},
	'src/sandbox/capability-probe.ts#probeWindows': {
		why: 'fixed cmd /c echo probe',
	},
	'src/sandbox/linux/bubblewrap-executor.ts#probeBwrapNamespace': {
		why: 'fixed bwrap namespace probe',
	},
	'src/sandbox/linux/bubblewrap-executor.ts#probeBwrap': {
		why: 'bwrap version probe',
	},
	'src/sandbox/macos/sandbox-exec-executor.ts#probeSandboxExec': {
		why: 'fixed sandbox-exec probe',
	},
	'src/sandbox/win32/restricted-environment-executor.ts#probeWindowsSandbox': {
		why: 'fixed cmd /c echo probe',
	},
	'src/sandbox/win32/runner-client.ts#findRunnerBinary': {
		why: 'where lookup',
	},
	'src/sandbox/win32/runner-client.ts#probe': {
		why: "the runner's fixed --probe",
	},
	'src/services/harness-optimizer/comparative.ts#resolveHeadCommit': {
		why: 'git rev-parse',
	},
	'src/tools/checkpoint.ts#captureIndexEntryForBackup': {
		why: 'git cat-file',
	},
	'src/tools/co-change-analyzer.ts#detectDarkMatter': { why: 'git rev-list' },
	'src/tools/diff-summary.ts#execGit': {
		why: 'callers pass cat-file and show of a blob',
	},
	'src/turbo/lean/upstream-committed.ts#probe': {
		why: 'callers pass rev-parse and symbolic-ref',
	},
	'src/utils/gh-executable.ts#probeCandidate': { why: 'gh --version' },
	'src/utils/git-executable.ts#probeCandidate': { why: 'git --version' },
	'src/utils/git-executable.ts#probeCandidateAsync': { why: 'git --version' },
	'src/utils/gitignore-warning.ts#ensureSwarmGitExcluded': {
		why: 'git rev-parse',
		calls: 2,
		word: 'rev-parse',
	},
	'src/utils/glab-executable.ts#probeCandidate': { why: 'glab --version' },
	'src/workflow/coder-settlement.ts#probeBranchExists': { why: 'git show-ref' },
	'src/workflow/coder-settlement.ts#deriveCommittedSettlementAuthorityIdentity':
		{ why: 'git merge-base' },
	'src/utils/sync-spawn-clock.ts#refreshSyncSpawnClock': {
		why: 'cmd /d /c exit 0 runs no project code',
	},
};

/**
 * The spawn wrapper itself keeps its own table: it starts what its caller
 * passes, with the env its caller passes, so the mark is each caller's.
 */
const WRAPPER: Record<string, Entry> = {
	'src/utils/bun-compat.ts#spawnTaskkill': { why: 'taskkill' },
	'src/utils/bun-compat.ts#bunSpawn': {
		why: "starts the caller's command with the caller's env",
		calls: 2,
	},
	'src/utils/bun-compat.ts#bunSpawnSync': {
		why: "starts the caller's command with the caller's env",
		calls: 2,
	},
};

const ENTRIES: Record<string, Entry> = { ...READ_ONLY, ...WRAPPER };

function sources(dir: string): string[] {
	return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(
		(entry) => {
			const file = `${dir}/${entry.name}`;
			if (entry.isDirectory()) {
				return entry.name === '__tests__' ? [] : sources(file);
			}
			return /\.ts$/.test(file) && !/\.(test|spec|d)\.ts$/.test(file)
				? [file]
				: [];
		},
	);
}

const calls = sources('src')
	.sort()
	.flatMap((file) =>
		analyzeSpawnSites(file, readFileSync(path.join(ROOT, file), 'utf8')).map(
			(call) => ({ ...call, key: `${file}#${call.fn}` }),
		),
	);

const covers = (entry: Entry | undefined, call: SpawnCall): boolean =>
	entry !== undefined &&
	(entry.word === undefined || call.words.includes(entry.word));

const needMark = calls.filter((call) => !covers(ENTRIES[call.key], call));

const report = (text: string): string =>
	analyzeSpawnSites('sample.ts', text)
		.map((c) => `${c.fn}#${c.ordinal}=${c.marked ? 'marked' : 'unmarked'}`)
		.join(' ');

describe('#4220 AC8 the analysis works (controls)', () => {
	test('an unmarked call next to a marked one is reported', () => {
		const got = report(`
			import { spawn } from 'node:child_process';
			function both() {
				spawn('a', [], { envOverrides: ${MARK}() });
				spawn('b', [], { cwd: '.' });
			}
		`);
		expect(got).toBe('both#1=marked both#2=unmarked');
	});

	test('options and env built in the same function count', () => {
		const got = report(`
			function inOptions() {
				const options = { cwd: '.', envOverrides: ${MARK}() };
				bunSpawn(['a'], options);
			}
			function inEnv() {
				const env = { ...process.env, ...${MARK}() };
				const options = { env };
				bunSpawn(['a'], options);
			}
			function assigned() {
				const options: Record<string, unknown> = {};
				options.env = ${MARK}();
				return new Promise(() => bunSpawn(['a'], options));
			}
			function assignedEnv() {
				const env = { ...${MARK}() };
				const options: Record<string, unknown> = {};
				options.env = env;
				bunSpawn(['a'], options);
			}
		`);
		expect(got).toBe(
			'inOptions#1=marked inEnv#1=marked assigned#1=marked assignedEnv#1=marked',
		);
	});

	test('a mark out of reach does not count', () => {
		const got = report(`
			import { spawnSync as run } from 'child_process';
			const SHARED = { envOverrides: ${MARK}() };
			function other() {
				const options = { env: ${MARK}() };
				return options;
			}
			function fromModule() {
				run('a', [], SHARED);
			}
			function fromParameter(options: object) {
				run('a', [], options);
				// ${MARK}()
				run('${MARK}()', [], { cwd: '.' });
			}
		`);
		expect(got).toBe(
			'fromModule#1=unmarked fromParameter#1=unmarked fromParameter#2=unmarked',
		);
	});

	test('a mark that is named but not called does not count', () => {
		const got = report(`
			function inCall() {
				spawn('a', [], { envOverrides: ${MARK} });
			}
			function inOptions() {
				const options = { env: { ...${MARK} } };
				bunSpawn(['a'], options);
			}
		`);
		expect(got).toBe('inCall#1=unmarked inOptions#1=unmarked');
	});

	test('a mark that a later entry can hide does not count', () => {
		const got = report(`
			function spreadAfter() {
				spawn('a', [], { envOverrides: { ...${MARK}(), ...other } });
			}
			function propertyAfter() {
				const env = { ...${MARK}(), LANG: 'C' };
				bunSpawn(['a'], { env });
			}
			function optionsAfter() {
				spawn('a', [], { envOverrides: ${MARK}(), ...options });
			}
			function sameNameAfter() {
				spawn('a', [], { env: ${MARK}(), env: other });
			}
			function last() {
				spawn('a', [], { envOverrides: { ...other, ...${MARK}() }, cwd: '.' });
			}
			function literalAfter() {
				spawn('a', [], { envOverrides: ${MARK}(), ...(x ? { detached: x } : {}) });
			}
		`);
		expect(got).toBe(
			'spreadAfter#1=unmarked propertyAfter#1=unmarked optionsAfter#1=unmarked sameNameAfter#1=unmarked last#1=marked literalAfter#1=marked',
		);
	});

	test('the walk sees a direct call, a seam call and an aliased import', () => {
		const got = [
			'src/git/branch.ts#gitExec',
			'src/tools/test-runner.ts#runTests',
			'src/utils/bun-compat.ts#spawnTaskkill',
		].map((key) => `${key}=${calls.filter((c) => c.key === key).length}`);
		expect(got).toEqual([
			'src/git/branch.ts#gitExec=1',
			'src/tools/test-runner.ts#runTests=1',
			'src/utils/bun-compat.ts#spawnTaskkill=1',
		]);
	});
});

describe('#4220 AC8 entries match the source (controls)', () => {
	for (const [key, entry] of Object.entries(ENTRIES)) {
		test(`entry ${key}`, () => {
			const unmarked = calls.filter(
				(c) => c.key === key && !c.marked && covers(entry, c),
			).length;
			const want = entry.calls ?? 1;
			expect(`AC8 ENTRY ${key}: ${unmarked} unmarked`).toBe(
				`AC8 ENTRY ${key}: ${want} unmarked`,
			);
		});
	}
});

describe('#4220 AC8 calls that need the mark carry it (red pins)', () => {
	for (const call of needMark) {
		const name = `${call.key} call ${call.ordinal}`;
		test(`marks ${name}`, () => {
			const result = call.marked
				? `AC8 MARKED CALL ${name}`
				: `AC8 UNMARKED CALL ${name}: no ${MARK}`;
			expect(result).toBe(`AC8 MARKED CALL ${name}`);
		});
	}
});
