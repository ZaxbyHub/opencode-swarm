import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import {
	git,
	pidAliveBash,
	readPidFile,
	SCRIPT,
	stopRun,
	survivorsOfRun,
} from '../../helpers/bounded-log';
import {
	cleanupScenes,
	FIXTURE_LIFE_S,
	type Scene,
	sceneEnv,
	teardown,
} from '../../helpers/repro-own-group';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * Issue 4279: a TERM to one run must stop that run's escaped jobs, also one
 * that ignores TERM, and must not touch a second run that is active.
 */

const roots: string[] = [];
const shellPath = (p: string) => JSON.stringify(p.replaceAll('\\', '/'));

/** A repo whose head leg starts one `set -m` job in its own group and waits. */
function newRun(name: string, ignoresTerm: boolean): Scene {
	const repo = canonicalMkdtemp(`repro-otherrun-${name}-`);
	roots.push(repo);
	const scratch = canonicalMkdtemp(`repro-otherrun-${name}-scratch-`);
	roots.push(scratch);
	const pidFile = path.join(scratch, 'check.pids');
	const readyFile = path.join(scratch, 'ready');
	const tmpRoot = path.join(scratch, 'tmp');
	fs.mkdirSync(tmpRoot);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'trace@example.invalid');
	git(repo, 'config', 'user.name', 'Trace');
	// The ready marker of the TERM-ignoring job is written after its trap.
	const job = ignoresTerm
		? `bash -c 'trap "" TERM; : > "$1"; exec sleep ${FIXTURE_LIFE_S}' job ${shellPath(readyFile)} &`
		: `sleep ${FIXTURE_LIFE_S} &`;
	fs.writeFileSync(
		path.join(repo, 'check.sh'),
		[
			'#!/usr/bin/env bash',
			'echo "CHILD-EXIT=0"',
			'if [ -d .git ]; then',
			'\tset -m',
			`\t${job}`,
			`\techo $! >> ${shellPath(pidFile)}`,
			'\tset +m',
			ignoresTerm ? '\t:' : `\t: > ${shellPath(readyFile)}`,
			'\twait',
			'fi',
			'exit 0',
			'',
		].join('\n'),
	);
	fs.chmodSync(path.join(repo, 'check.sh'), 0o755);
	fs.writeFileSync(path.join(repo, '.gitignore'), '.agents/\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	return {
		token: `repro-other-run-${crypto.randomUUID()}`,
		repo,
		base: git(repo, 'rev-parse', 'HEAD'),
		pidFile,
		readyFile,
		tmpRoot,
		runPidFile: path.join(scratch, 'run.pid'),
		bystanderPidFile: path.join(scratch, 'no-bystander.pid'),
		errFile: path.join(scratch, 'run.err'),
	};
}

function start(scene: Scene, slug: string): void {
	scene.proc = Bun.spawn(
		bashCommand(
			SCRIPT,
			...['run', '--base', scene.base, '--class', 'PRESERVING'],
			...['--id', 'C1', '--slug', slug, '--deps', 'none'],
			...['--expect', 'CHILD-EXIT=0', '--', 'bash', 'check.sh'],
		),
		{
			cwd: scene.repo,
			env: {
				...process.env,
				...sceneEnv(scene.token),
				TMPDIR: scene.tmpRoot,
				REPRO_CHECK_FORCE_FALLBACK: '0',
				REPRO_RUN_PIDFILE: scene.runPidFile,
			},
			stdin: 'ignore',
			stdout: 'ignore',
			stderr: 'ignore',
			timeout: 130_000,
		},
	);
}

function shell(cwd: string, script: string, ...pids: number[]) {
	return Bun.spawnSync({
		cmd: bashCommand('-c', script, 'sh', ...pids.map(String)),
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		// Bun 1.3.14 counts this limit from the previous spawnSync, so allow for waits.
		timeout: 60_000,
	});
}

/** Start both runs, prove the premises, then send TERM to run A only. */
async function signalFirstRun(a: Scene, b: Scene) {
	start(a, 'issue-a');
	start(b, 'issue-b');
	const ready = () =>
		[a, b].every(
			(s) => fs.existsSync(s.readyFile) && readPidFile(s.pidFile) !== null,
		);
	const deadline = performance.now() + 30_000;
	while (!ready() && performance.now() < deadline) await Bun.sleep(100);
	expect(ready(), 'both head legs must be ready').toBe(true);

	const jobA = readPidFile(a.pidFile) as number;
	const jobB = readPidFile(b.pidFile) as number;
	const runA = readPidFile(a.runPidFile) as number;
	const runB = readPidFile(b.runPidFile) as number;
	// Job A gets a TERM here: it must ignore it, or the last check is empty.
	const probe = shell(
		a.repo,
		'kill -TERM "$1" || exit 1; sleep 0.3; d=; for p; do kill -0 "$p" 2>/dev/null || d="$d $p"; done; echo "dead=$d"; read -r x < "/proc/$1/pgid"; read -r y < "/proc/$2/pgid"; echo "groups=$x $y"',
		jobA,
		jobB,
		runA,
		runB,
	).stdout.toString();
	expect(/^dead=(.*)$/m.exec(probe)?.[1], 'all four must be alive').toBe('');
	expect(
		/^groups=(.*)$/m.exec(probe)?.[1],
		'each job must lead its own process group',
	).toBe(`${jobA} ${jobB}`);

	const signal = shell(a.repo, 'kill -TERM "$1"', runA);
	expect(signal.exitCode, signal.stderr.toString()).toBe(0);
	const exitedA = await Promise.race([
		a.proc?.exited,
		Bun.sleep(30_000).then(() => null),
	]);
	return { exitedA, jobA, jobB, runB };
}

afterEach(() => {
	// The helper stops every recorded PID first; then these repos can go.
	const left = cleanupScenes();
	for (const root of roots.splice(0)) {
		try {
			safeRmRecursive(root);
		} catch {
			left.fixtures.push(root);
		}
	}
	expect(left).toEqual({
		fixtures: [],
		descendants: [],
		scenes: [],
		nativeJobs: [],
	});
});

test.skipIf(process.platform !== 'win32')(
	'a signal to one run stops its escaped job and leaves another run alone',
	async () => {
		const a = newRun('a', true);
		const b = newRun('b', false);
		try {
			const run = await signalFirstRun(a, b);
			expect(run.exitedA, 'run A must stop after TERM').not.toBeNull();
			expect(
				{ runner: pidAliveBash(run.runB), job: pidAliveBash(run.jobB) },
				'run B and its job must not be touched',
			).toEqual({ runner: true, job: true });
			expect(
				await survivorsOfRun([run.jobA]),
				"a job outside the check's process group that ignores TERM survived the signal",
			).toEqual([]);
		} finally {
			// Both runs stop before anything is removed by force.
			for (const s of [a, b]) if (s.proc) await stopRun(s.proc, s.runPidFile);
			await teardown(a);
			await teardown(b);
		}
	},
	120_000,
);
