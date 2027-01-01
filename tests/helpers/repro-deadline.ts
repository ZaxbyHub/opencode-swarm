import { expect } from 'bun:test';
import * as fs from 'node:fs';
import { bashCommand } from './bash';
import { SCRIPT } from './bounded-log';
import {
	FIXTURE_LIFE_S,
	newScene,
	type Scene,
	sceneEnv,
	shellPath,
	stopScene,
	teardown,
} from './repro-own-group';

/**
 * Shared scene for issue 4349: `repro-check.sh run` must also stop the
 * processes of a timed-out check that LEFT its process group. Nothing here is
 * selected or stopped by a recorded number, because numbers are reused: every
 * process holds a unique lifetime in its command line (`sleep 150.<digits>`),
 * and on Windows also the token of the scene in its environment.
 */

/** How a child leaves the group of the check. */
export type Escape =
	| 'set-m'
	| 'set-m-native'
	| 'timeout'
	| 'timeout-native'
	| 'setsid';

const WINDOWS = process.platform === 'win32';
/** The scene needs about 3 s; a loaded Windows host needs more. */
const DEADLINE_S = WINDOWS ? 15 : 8;

/** Lifetimes that are not confirmed stopped, with the token of their scene. */
const open = new Map<string, string>();

function newLife(token: string): string {
	const digits = crypto.getRandomValues(new Uint32Array(2)).join('');
	const life = `${FIXTURE_LIFE_S}.${digits.padStart(12, '1')}`;
	open.set(life, token);
	return life;
}

function output(cmd: string[], env: Record<string, string> = {}): string {
	const result = Bun.spawnSync({
		cmd,
		cwd: process.cwd(),
		env: { ...process.env, ...env },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		// Bun 1.3.14 counts this limit from the previous spawnSync.
		timeout: 120_000,
	});
	// No answer is not "no process".
	if (result.exitCode !== 0)
		throw new Error(`process list failed: ${result.stderr.toString()}`);
	return result.stdout.toString();
}

/** Git Bash `grep` can crash on /proc (status above 2): then scan again. */
const LIST_BY_TOKEN = [
	'for _ in 1 2 3 4 5 6 7 8; do',
	'  files=$(grep -lzxF -- "$1" /proc/[0-9]*/environ 2>/dev/null)',
	'  [ $? -le 2 ] || continue',
	'  for f in $files; do echo "bash $f"; done',
	'  exit 0',
	'done',
	'exit 1',
].join('\n');

/** The query reads the lifetime from its environment, so it never finds itself. */
function nativeQuery(life: string, action: string): string {
	return output(
		[
			...['powershell.exe', '-NoProfile', '-NonInteractive', '-Command'],
			`$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($env:LIFE) } | ForEach-Object { ${action} }; exit 0`,
		],
		{ LIFE: life },
	);
}

/** The live processes that hold this lifetime, one line for each. */
export function holders(life: string, token: string): string[] {
	const text = WINDOWS
		? output(
				bashCommand('-c', LIST_BY_TOKEN, 'sh', `REPRO_FIXTURE_TOKEN=${token}`),
			) + nativeQuery(life, '"native $($_.CommandLine)"')
		: output(['ps', '-axww', '-o', 'pid=,stat=,args='])
				.split('\n')
				.filter((line) => line.includes(life) && !/^\s*\d+\s+Z/.test(line))
				.join('\n');
	return text
		.split('\n')
		.map((line) => line.trim())
		.filter(Boolean);
}

/** Stop every process that holds this lifetime, and nothing else. */
function stopHolders(life: string, token: string): void {
	for (let round = 0; round < 5; round++) {
		if (WINDOWS) {
			stopScene(token);
			nativeQuery(
				life,
				'Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue',
			);
		} else {
			// Each number comes from a list that was read just now.
			for (const line of holders(life, token))
				try {
					process.kill(Number.parseInt(line, 10), 'SIGKILL');
				} catch {
					// It ended by itself; the next list decides.
				}
		}
		Bun.sleepSync(200);
		if (holders(life, token).length === 0) {
			open.delete(life);
			return;
		}
	}
}

/** The lifetimes that still have a live process; must be empty after a test. */
export function stopAllHolders(): string[] {
	for (const [life, token] of [...open]) stopHolders(life, token);
	return [...open.keys()];
}

const nativeFile = (pidFile: string) => `${pidFile}.native`;
const nativeScript = (pidFile: string) => `${pidFile}.cjs`;

function checkScript(
	life: string,
	escapes: readonly Escape[],
	{ pidFile, readyFile }: Pick<Scene, 'pidFile' | 'readyFile'>,
): string[] {
	// Each native program starts one more, detached so that it outlives its
	// parent. Git Bash does not list that one. It writes one line when it runs.
	fs.writeFileSync(
		nativeScript(pidFile),
		`if (process.argv[3] === 'child') require('node:fs').appendFileSync(${JSON.stringify(nativeFile(pidFile))}, 'up\\n');
else require('node:child_process').spawn(process.execPath, [__filename, process.argv[2], 'child'], { detached: true, stdio: 'ignore' }).unref();
setTimeout(() => {}, ${FIXTURE_LIFE_S}000);
`,
	);
	const native = `${shellPath(process.execPath)} ${shellPath(nativeScript(pidFile))} ${life}`;
	const start: Record<Escape | 'control', string> = {
		control: `sleep ${life}`,
		'set-m': `sleep ${life}`,
		'set-m-native': native,
		timeout: `timeout ${FIXTURE_LIFE_S} sleep ${life}`,
		'timeout-native': `timeout ${FIXTURE_LIFE_S} ${native}`,
		setsid: `setsid sleep ${life}`,
	};
	const add = (name: Escape | 'control') => [
		`\t${start[name]} &`,
		`\tentries="$entries ${name}:$!"`,
	];
	const usesJobControl = (name: Escape) => name.startsWith('set-m');
	return [
		'#!/usr/bin/env bash',
		'echo "CHILD-EXIT=0"',
		'# Head leg only: there .git is a directory. The base leg ends at once.',
		'if [ -d .git ]; then',
		'\tentries=',
		...add('control'),
		...escapes.filter((name) => !usesJobControl(name)).flatMap(add),
		'\t# Job control: each job below gets its own group.',
		'\tset -m',
		...escapes.filter(usesJobControl).flatMap(add),
		'\tset +m',
		'\tsleep 1',
		'\tfor entry in $entries; do',
		'\t\tpid=${entry#*:}',
		'\t\tkill -0 "$pid" || continue',
		'\t\tif [ -r "/proc/$pid/pgid" ]; then read -r group < "/proc/$pid/pgid"',
		'\t\telse group=$(ps -o pgid= -p "$pid"); fi',
		`\t\techo "\${entry%%:*}=\${group// /}" >> ${shellPath(pidFile)}`,
		'\tdone',
		`\t: > ${shellPath(readyFile)}`,
		`\tsleep ${life}`,
		'fi',
		'exit 0',
		'',
	];
}

/**
 * Run a check that starts `escapes` and then exceeds its deadline. Proves the
 * premises: each of them was alive outside the group of the check, and the run
 * reports TIMEOUT. Returns what is alive directly after the run: the processes
 * of the check, and a process with the same name and folder that the check did
 * not start.
 */
export async function runPastDeadline(
	escapes: readonly Escape[],
	forceFallback: '0' | '1',
): Promise<{ survivors: string[]; stranger: string[] }> {
	let life = '';
	const scene = newScene((paths) => {
		life = newLife(paths.token);
		return checkScript(life, escapes, paths);
	});
	const strangerToken = `${scene.token}-stranger`;
	const strangerLife = newLife(strangerToken);
	const outFile = `${scene.errFile}.out`;
	try {
		scene.bystander = Bun.spawn(
			WINDOWS
				? bashCommand('-c', 'exec sleep "$1"', 'sh', strangerLife)
				: ['sleep', strangerLife],
			{
				cwd: scene.repo,
				env: { ...process.env, ...sceneEnv(strangerToken) },
				stdin: 'ignore',
				stdout: 'ignore',
				stderr: 'ignore',
				timeout: (FIXTURE_LIFE_S + 10) * 1000,
			},
		);
		scene.proc = Bun.spawn(
			bashCommand(
				SCRIPT,
				...['run', '--base', scene.base, '--class', 'PRESERVING'],
				...['--id', 'C1', '--slug', 'issue-1', '--deps', 'none'],
				...['--timeout', String(DEADLINE_S), '--expect', 'CHILD-EXIT=0'],
				...['--', 'bash', 'check.sh'],
			),
			{
				cwd: scene.repo,
				env: {
					...process.env,
					...sceneEnv(scene.token),
					TMPDIR: scene.tmpRoot,
					REPRO_CHECK_FORCE_FALLBACK: forceFallback,
					REPRO_RUN_PIDFILE: scene.runPidFile,
				},
				stdin: 'ignore',
				stdout: Bun.file(outFile),
				stderr: Bun.file(scene.errFile),
				timeout: 90_000,
			},
		);
		const exit = await scene.proc.exited;
		const survivors = holders(life, scene.token);
		const stranger = holders(strangerLife, strangerToken);

		expect(fs.existsSync(scene.readyFile), 'the scene must be ready').toBe(
			true,
		);
		const groups = new Map(
			fs
				.readFileSync(scene.pidFile, 'utf8')
				.trim()
				.split('\n')
				.map((line) => line.split('=') as [string, string]),
		);
		expect([...groups.keys()].sort(), 'all must be alive').toEqual(
			['control', ...escapes].sort(),
		);
		for (const name of escapes)
			expect(
				groups.get(name),
				`${name} must be outside the group of the check`,
			).not.toBe(groups.get('control'));
		const natives = escapes.filter((name) => name.endsWith('-native')).length;
		if (natives > 0)
			expect(
				fs.readFileSync(nativeFile(scene.pidFile), 'utf8'),
				'each native program must have started its own child',
			).toBe('up\n'.repeat(natives));
		expect(fs.readFileSync(outFile, 'utf8')).toMatch(
			/^- head: .* exit=124 result=TIMEOUT /m,
		);
		expect(exit).toBe(6);
		return { survivors, stranger };
	} finally {
		stopHolders(life, scene.token);
		stopHolders(strangerLife, strangerToken);
		await teardown(scene);
	}
}
