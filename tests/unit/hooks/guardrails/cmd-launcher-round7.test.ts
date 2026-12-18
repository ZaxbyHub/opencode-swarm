/**
 * PR #4160 round 7: the cmd.exe launcher reading refused ordinary bash.
 *
 * - In bash text only a blank ends the binary. `cmd=…` is an assignment,
 *   `cmd/…` and `./cmd/…` are paths, `cmd,x` is one word: Git Bash ran none
 *   of `cmd=/c`, `cmd/c`, `cmd,/c` or `cmd.exe/c` as cmd.exe. cmd.exe text
 *   keeps the glued forms (`cmd/c`, `cmd,/c` and `cmd=/c` ran `echo`).
 * - In cmd.exe text an unquoted path with a `/` names no cmd.exe: `./cmd/x`
 *   ran `.`, `x/cmd` ran `x`, `C:/…/cmd.exe` was a syntax error.
 * - With no command switch cmd.exe runs nothing. The guard still refuses a
 *   delete or link word in the arguments, and a launcher or `if`/`for` word
 *   unless every argument character is plain (letters, digits, blanks, `-`
 *   `.` `_` `=`): with no `/`, quote, escape or expansion no switch can be
 *   built, while `cmd x"/"c …` and `cmd $'\x2f\x2f'c …` both ran their
 *   payload from Git Bash.
 * - The directory-context readings of a `sub` whose unwrap crossed a
 *   launcher carry the cmd.exe bit: `env -C .. cmd //c 'cmd;/c rd …'` runs
 *   `rd` from `..`.
 * - The blanked reading turns a separator run into one blank.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	DC_CMD_LAUNCHER_UNREAD_REASON,
	dcCollectSegmentOccurrences,
} from '../../../../src/hooks/guardrails/destructive-command';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r7-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const RD = 'rd /s /q ..\\outside-x';
const RD_REASON = /^BLOCKED: Recursive delete target "\.\.?[\\/]outside-x"/;

async function expectAllowed(command: string) {
	const row = await matrix.run(command);
	expect({ command, gate: [row.architect, row.coder] }).toEqual({
		command,
		gate: [null, null],
	});
	expect(row.explain.decision).toBe('allow');
	expect(row.explainScoped.decision).toBe('allow');
}

async function expectRefused(command: string, reason: string | RegExp) {
	const row = await matrix.run(command);
	for (const message of [row.architect, row.coder]) {
		if (typeof reason === 'string') expect(message).toBe(reason);
		else expect(message).toMatch(reason);
	}
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

/** The `shell` tool on a cmd.exe host: the command is cmd.exe text. */
const cmdHost = (command: string) => gateOnCmdHost(matrix.workspace, command);

/** Allowed in bash text and on a cmd.exe host. */
const ALLOWED_EVERYWHERE = [
	// an assignment whose value cmd.exe reads as plain arguments
	'cmd=start npm run dev',
	'CMD=sh',
	// a path with a `/` before `cmd`: no cmd.exe on either side
	'./cmd/server/start.sh',
	'./cmd/app/start.sh',
	'./cmd/server/server start',
	'./cmd/tool/tool rm cache',
	'./cmd/foo del x',
	'./cmd/tools/bash-helper',
	// plain words after the binary: no switch can be built from them
	'cmd --shell=bash',
	'cmd x y z if a',
	'cmd help for',
	'cmd help if',
	// cmd is not the command word
	'go run ./cmd/server',
	'for cmd in start stop; do echo $cmd; done',
];

/**
 * Allowed in bash text; on a cmd.exe host cmd.exe really launches cmd.exe
 * from them (`,` `;` `=` are blanks, a bare `cmd` takes a glued `/`) and its
 * arguments read like the refused `cmd foo rd`, `cmd x "rd …"` or
 * `cmd x /dc start a`. cmd.exe runs nothing there either: the refusal is
 * the deliberate no-switch boundary, not a reading of a delete.
 */
const BASH_ONLY = [
	'CMD="npm start"; $CMD',
	'cmd="bash run.sh"; echo $cmd',
	"cmd='sh build.sh'",
	'cmd="rm -rf build"',
	'cmd/scripts/del.sh',
	'cmd/build/if.sh',
	'cmd/dev.sh start',
	'cmd,foo rm',
];

describe('bash text: only a blank ends the binary', () => {
	for (const command of [...ALLOWED_EVERYWHERE, ...BASH_ONLY]) {
		test(`allowed: ${command}`, async () => {
			await expectAllowed(command);
		});
	}

	test('a glued switch after a bash path is no launcher in the unwrap', async () => {
		// `nohup` runs the file `cmd/c`, not cmd.exe (refused at da6b418b1)
		await expectAllowed(`nohup cmd/c ${RD}`);
	});

	test('a blank after the binary still launches cmd.exe', async () => {
		await expectRefused(`cmd /c ${RD}`, RD_REASON);
		await expectRefused(`/c/Windows/System32/cmd /c ${RD}`, RD_REASON);
	});
});

describe('cmd.exe text', () => {
	test('allowed on a cmd.exe host', async () => {
		for (const command of ALLOWED_EVERYWHERE) {
			expect({ command, verdict: await cmdHost(command) }).toEqual({
				command,
				verdict: null,
			});
		}
	});

	test('the no-switch boundary on a cmd.exe host', async () => {
		for (const command of BASH_ONLY) {
			expect({ command, verdict: await cmdHost(command) }).toEqual({
				command,
				verdict: DC_CMD_LAUNCHER_UNREAD_REASON,
			});
		}
	});

	test('a glued separator or switch still ends the binary', async () => {
		for (const head of ['cmd,/c', 'cmd;/c', 'cmd=/c', 'cmd/c', 'cmd.exe/c']) {
			expect(await cmdHost(`${head} ${RD}`)).toMatch(RD_REASON);
		}
	});
});

describe('a switch that bash builds is refused', () => {
	// no delete word: only the launcher word can refuse these
	for (const command of [
		'cmd x"/"c powershell -c echo hi',
		"cmd $'\\x2f\\x2f'c powershell -c echo hi",
		'cmd x /dc pwsh -c echo hi',
	]) {
		test(command, async () => {
			await expectRefused(command, DC_CMD_LAUNCHER_UNREAD_REASON);
		});
	}
});

describe('a cmd.exe payload run from another directory', () => {
	// `build` is an allowed target in the workspace, `../build` is not
	for (const command of [
		"env -C .. cmd //c 'cmd;/c rd //s //q build'",
		"env -C .. cmd //c 'rd;/s;/q build'",
		"env -C .. cmd //c 'rd //s //q build'",
		"env -C .. cmd //c 'echo a & cmd;/c rd //s //q build'",
	]) {
		test(command, async () => {
			await expectRefused(
				command,
				/^BLOCKED: Recursive delete target "\.\.[\\/]build"/,
			);
		});
	}
});

describe('the blanked reading', () => {
	test('turns a separator run into one blank', () => {
		const { occurrences } = dcCollectSegmentOccurrences(
			'rd;;;/s,,,/q ..\\outside-x',
			process.cwd(),
			undefined,
			{ topLevelCmd: true },
		);
		expect(occurrences.map((o) => o.segment)).toContain(RD);
	});
});

describe('a bash compound body is checked like a top-level command', () => {
	// The body after `do`, `then`, `{` and `(` is read as its own segment, so
	// the human-only swarm command check reaches it (main allowed every row
	// below except the plain loop of `echo`).
	for (const command of [
		'for c in x; do bunx opencode-swarm run acknowledge-spec-drift; done',
		'if true; then bunx opencode-swarm run acknowledge-spec-drift; fi',
		'{ bunx opencode-swarm run acknowledge-spec-drift; }',
	]) {
		test(`refused: ${command}`, async () => {
			await expectRefused(command, /human-only swarm command/);
		});
	}
	// A runner whose subcommand is a variable is refused at the top level
	// (`npm run $cmd`, since #2200); a loop body gets the same answer, a
	// `for` loop over literal words included (its variable is never read as
	// a loop word).
	test('the gate refuses `npm run $cmd` in a loop body as at the top level', async () => {
		for (const command of [
			'npm run $cmd',
			'for cmd in build test lint; do npm run $cmd; done',
			'while read cmd; do npm run $cmd; done < list.txt',
		]) {
			const row = await matrix.run(command);
			for (const message of [row.architect, row.coder]) {
				expect(message).toMatch(/unresolvable shell variable/);
			}
		}
	});
	test('allowed: a loop whose body runs no runner', async () => {
		await expectAllowed('for cmd in start stop; do echo $cmd; done');
	});
});

describe('the form bound on a cmd /c statement chain (documented counts)', () => {
	// The release note states these counts; a statement holding `;` is also
	// read at cmd.exe's operators, so it reaches the bound at half the count.
	const statements = (n: number, statement: (i: number) => string) =>
		`cmd /c "${Array.from({ length: n }, (_, i) => statement(i)).join(' & ')}"`;
	const SHAPES: [string, number, (i: number) => string][] = [
		['echo a;b', 128, (i) => `echo a${i};b`],
		['echo', 256, (i) => `echo ${i}`],
		['set k=v', 256, (i) => `set k${i}=v`],
	];
	for (const [name, bound, statement] of SHAPES) {
		for (const topLevelCmd of [false, true]) {
			test(`${name}: ${bound - 1} read, ${bound} refused (cmd.exe host: ${topLevelCmd})`, () => {
				const read = (n: number) =>
					dcCollectSegmentOccurrences(
						statements(n, statement),
						process.cwd(),
						undefined,
						{ topLevelCmd },
					).depthFailure;
				expect(read(bound - 1)).toBeNull();
				expect(read(bound)).not.toBeNull();
			});
		}
	}
});
