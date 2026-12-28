/**
 * #4220 AC8: processes the plugin starts to run project code carry the mark
 * `SWARM_AGENT_SHELL=1` and lose `SWARM_ALLOW_HUMAN_ONLY_CLI`.
 *
 * Each row starts a real `-e` child through the production spawner and reads
 * the two variables it saw. The parent holds the override and no mark, and
 * must be left as it was. Git hook sites are in
 * agent-shell-marker-git-4220.test.ts. Red at base, green after the fix.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { spawnAsync } from '../../../src/hooks/spawn-helper';
import {
	executeMutation,
	_internals as mutationInternals,
} from '../../../src/mutation/engine';
import { buildDefaultPolicy } from '../../../src/sandbox/win32/runner-client';
import { runArgv } from '../../../src/services/directive-predicate-runner';
import {
	_internals as buildInternals,
	runBuildCheck,
} from '../../../src/tools/build-check';
import {
	runTests,
	_internals as testRunnerInternals,
} from '../../../src/tools/test-runner';
import { runExternalTool } from '../../../src/utils/external-tool-runner';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

const VARS = [
	'SWARM_AGENT_SHELL',
	'OPENCODE_SESSION_ID',
	'SWARM_ALLOW_HUMAN_ONLY_CLI',
] as const;

const saved = new Map<string, string | undefined>();
const restores: (() => void)[] = [];
let dir = '';

beforeEach(() => {
	for (const name of VARS) {
		saved.set(name, process.env[name]);
		delete process.env[name];
	}
	process.env.SWARM_ALLOW_HUMAN_ONLY_CLI = '1';
	dir = canonicalMkdtemp('agent-mark-spawn-');
});

afterEach(() => {
	for (const restore of restores.splice(0)) restore();
	for (const name of VARS) {
		const value = saved.get(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	removeTreeWithRetry(dir);
});

const outFile = () => path.join(dir, 'child-env.json');

/** Script that records what the child sees. */
const probe = () =>
	`require('node:fs').writeFileSync(${JSON.stringify(outFile())},JSON.stringify({mark:process.env.SWARM_AGENT_SHELL??null,override:process.env.SWARM_ALLOW_HUMAN_ONLY_CLI??null,own:process.env.OWN_VALUE??null}))`;

const probeArgv = (): string[] => [process.execPath, '-e', probe()];

/** `AC8 MARKED <site>`, or what the child and the parent held instead. */
function markVerdict(site: string, own: string | null = null): string {
	if (!existsSync(outFile())) {
		throw new Error(`fixture: the ${site} child wrote nothing`);
	}
	const seen = JSON.parse(readFileSync(outFile(), 'utf8')) as {
		mark: string | null;
		override: string | null;
		own: string | null;
	};
	// The parent's own environment must not be edited to get there.
	const parent = `${process.env.SWARM_AGENT_SHELL ?? 'none'}/${process.env.SWARM_ALLOW_HUMAN_ONLY_CLI ?? 'none'}`;
	const got = `mark=${seen.mark} override=${seen.override ? seen.override : 'none'} own=${seen.own} parent=${parent}`;
	const want = `mark=1 override=none own=${own} parent=none/1`;
	return got === want
		? `AC8 MARKED ${site}`
		: `AC8 UNMARKED ${site}: got ${got} want ${want}`;
}

/** Swap a `bunSpawn` seam: keep its options, run the probe instead. */
function probeBunSpawn(seam: { bunSpawn: typeof buildInternals.bunSpawn }) {
	const real = seam.bunSpawn;
	seam.bunSpawn = ((_command: string[], options?: object) =>
		real(probeArgv(), options)) as typeof real;
	restores.push(() => {
		seam.bunSpawn = real;
	});
}

const external = (env?: Record<string, string>) =>
	runExternalTool({
		executable: process.execPath,
		args: ['-e', probe()],
		cwd: dir,
		timeoutMs: 30_000,
		maxStdoutBytes: 4096,
		maxStderrBytes: 4096,
		...(env ? { env } : {}),
	});

describe('#4220 AC8 plugin spawners mark their children', () => {
	test('P01 runExternalTool with no env', async () => {
		await external();
		expect(markVerdict('P01 runExternalTool')).toBe(
			'AC8 MARKED P01 runExternalTool',
		);
	}, 60_000);

	test('P02 runExternalTool with an explicit env keeps its values', async () => {
		const env: Record<string, string> = {
			OWN_VALUE: 'kept',
			SWARM_ALLOW_HUMAN_ONLY_CLI: '1',
		};
		for (const name of ['PATH', 'SystemRoot', 'TEMP', 'TMP']) {
			const value = process.env[name];
			if (value !== undefined) env[name] = value;
		}
		const before = { ...env };
		await external(env);
		expect(env).toEqual(before);
		expect(markVerdict('P02 runExternalTool env', 'kept')).toBe(
			'AC8 MARKED P02 runExternalTool env',
		);
	}, 60_000);

	test('P03 spawnAsync (incremental verify, skill smoke)', async () => {
		await spawnAsync(probeArgv(), dir, 30_000);
		expect(markVerdict('P03 spawnAsync')).toBe('AC8 MARKED P03 spawnAsync');
	}, 60_000);

	test('P04 test_runner', async () => {
		writeFileSync(path.join(dir, 'a.test.ts'), '// never run\n');
		probeBunSpawn(testRunnerInternals);
		await runTests(
			'bun',
			'convention',
			[path.join(dir, 'a.test.ts')],
			false,
			30_000,
			dir,
			false,
		);
		expect(markVerdict('P04 test_runner')).toBe('AC8 MARKED P04 test_runner');
	}, 60_000);

	test('P05 build_check', async () => {
		writeFileSync(
			path.join(dir, 'package.json'),
			JSON.stringify({ name: 'x', scripts: { build: 'echo build' } }),
		);
		writeFileSync(path.join(dir, 'bun.lock'), '');
		probeBunSpawn(buildInternals);
		await runBuildCheck(dir, { scope: 'all', mode: 'both' });
		expect(markVerdict('P05 build_check')).toBe('AC8 MARKED P05 build_check');
	}, 60_000);

	test('P06 mutation legacy spawnSync seam', async () => {
		writeFileSync(path.join(dir, 'a.txt'), 'one\n');
		const real = mutationInternals.spawnSync;
		mutationInternals.spawnSync = ((
			executable: string,
			args: string[],
			options: object,
		) =>
			executable === 'bun'
				? real(process.execPath, ['-e', probe()], options)
				: real(executable, args, options)) as typeof real;
		restores.push(() => {
			mutationInternals.spawnSync = real;
		});
		await executeMutation(
			{
				id: 'm1',
				filePath: 'a.txt',
				functionName: 'f',
				mutationType: 'literal',
				patch: '--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-one\n+two\n',
			} as Parameters<typeof executeMutation>[0],
			['bun', 'test'],
			['a.test.ts'],
			dir,
		);
		expect(markVerdict('P06 mutation legacy seam')).toBe(
			'AC8 MARKED P06 mutation legacy seam',
		);
	}, 60_000);

	test('P07 directive predicate runArgv', async () => {
		await runArgv(probeArgv(), dir);
		expect(markVerdict('P07 runArgv')).toBe('AC8 MARKED P07 runArgv');
	}, 60_000);

	test('P08 the Windows runner policy passes both mark names through', () => {
		const allow = buildDefaultPolicy(dir, 'run-4220').env_allowlist;
		const got = VARS.map((name) => `${name}=${allow.includes(name)}`).join(' ');
		const want =
			'SWARM_AGENT_SHELL=true OPENCODE_SESSION_ID=true SWARM_ALLOW_HUMAN_ONLY_CLI=false';
		const result =
			got === want
				? 'AC8 MARKED P08 policy'
				: `AC8 UNMARKED P08 policy: got ${got} want ${want}`;
		expect(result).toBe('AC8 MARKED P08 policy');
	});
});
