/**
 * PR #4160 Stage B mutation-test gap pins (test-engineer proposal from
 * round 3, adopted in round 4) for the cmd.exe
 * provenance bit and the second (caret-kept) reading. Each group names the
 * mutant it kills. Direct calls and the shared four-cell gate matrix; no
 * mocks, no clocks.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	cmdUncaretLetters,
	dcCmdStatementPrefixAnalysis,
} from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import {
	DC_PREFIX_CLOSURE_REASON,
	DC_PREFIX_UNREAD_REASON,
	dcCollectSegmentOccurrences,
} from '../../../../src/hooks/guardrails/destructive-command';
import {
	hostShellIsCmd,
	resetObservedHostShell,
} from '../../../../src/hooks/shell-executor-context';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-unread-gaps-');

afterAll(() => {
	resetObservedHostShell();
	matrix.dispose();
});
afterEach(() => {
	resetObservedHostShell();
});

/** An `if` whose rd is the eleventh token: past every candidate. */
const UNREAD_IF = 'IF zz a b c d e f g h i rd /s /q ..\\outside-x';

describe('a bash-run unwrap of an unread head is not cmd-executed', () => {
	// Kills: bounded unwrap products always marked cmd-executed (P15) and
	// chdir-expansion products always marked cmd-executed (P17b).
	// Bash finds no command `IF`, so every row is AAAA as the bare
	// top-level UNREAD_IF row is.
	for (const command of [
		`bash -c '${UNREAD_IF}'`,
		`env ${UNREAD_IF}`,
		`sudo ${UNREAD_IF}`,
		`cd sub && ${UNREAD_IF}`,
		`(cd sub; ${UNREAD_IF})`,
		`pushd sub && ${UNREAD_IF}`,
		`env -C sub ${UNREAD_IF}`,
		`env --chdir=sub ${UNREAD_IF}`,
		`sudo -D sub ${UNREAD_IF}`,
		`env -C sub bash -c '${UNREAD_IF}'`,
	]) {
		test(`allowed in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBeNull();
			expect(row.coder).toBeNull();
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		});
	}
});

describe('a cmd-run chdir wrapper keeps the unread refusal', () => {
	// Kills (with the group above): chdir-expansion products losing the bit
	// (P17) or always carrying it (P17b).
	for (const command of [
		`cmd /c env -C sub ${UNREAD_IF}`,
		`cmd /c env --chdir=sub ${UNREAD_IF}`,
		`cmd /c sudo -D sub ${UNREAD_IF}`,
		`start env -C sub ${UNREAD_IF}`,
		// the bash prefix peel of a cmd-executed text keeps the bit (documented:
		// "the bit is never cleared"; kills P8)
		`cmd /c A=1 ${UNREAD_IF}`,
		`cmd /c then ${UNREAD_IF}`,
		`cmd /c ! ${UNREAD_IF}`,
		`start A=1 ${UNREAD_IF}`,
	]) {
		test(`refused in every cell: ${command}`, async () => {
			const row = await matrix.run(command);
			expect(row.architect).toBe(DC_PREFIX_UNREAD_REASON);
			expect(row.coder).toBe(DC_PREFIX_UNREAD_REASON);
			expect(row.explain.decision).toBe('block');
			expect(row.explainScoped.decision).toBe('block');
		});
	}
});

describe('dcCollectSegmentOccurrences topLevelCmd option', () => {
	const cwd = matrix.workspace;

	// Kills: `options?.topLevelCmd !== false` (Y3), which turns the omitted
	// option (junction-check and backtick-form callers) into cmd-executed.
	// Round 4 R-1 put the win32 shell-tool default in the gate's caller
	// (shellToolTopLevelIsCmd); the option itself still defaults to bash.
	// The matrix rows in this file run the `bash` tool, so R-1 leaves them
	// unchanged on every platform.
	test('omitted option means bash', () => {
		expect(
			dcCollectSegmentOccurrences(UNREAD_IF, cwd, UNREAD_IF).depthFailure,
		).toBeNull();
		expect(
			dcCollectSegmentOccurrences(UNREAD_IF, cwd, UNREAD_IF, {}).depthFailure,
		).toBeNull();
		expect(
			dcCollectSegmentOccurrences(UNREAD_IF, cwd, UNREAD_IF, {
				topLevelCmd: false,
			}).depthFailure,
		).toBeNull();
	});

	test('true refuses with the unread reason, and only then', () => {
		const failure = dcCollectSegmentOccurrences(UNREAD_IF, cwd, UNREAD_IF, {
			topLevelCmd: true,
		}).depthFailure;
		expect(failure?.reason).toBe(DC_PREFIX_UNREAD_REASON);
	});
});

describe('the caret-kept second reading refuses on its own failure', () => {
	// Kills: the second reading's failure return dropped (C6). Twenty
	// `cmd /c IF exist x^ y` layers: the decoded reading peels `x y` as one
	// condition and stops at the body `y …`, the caret-kept reading follows
	// the chain past the closure's step bound. The same text with a plain
	// blank is analysed to the end.
	const chain = (blank: string) =>
		`${`cmd /c IF exist x${blank}y `.repeat(20)}echo hi`;

	test('only the caret-kept reading nests past the bound', () => {
		const cwd = matrix.workspace;
		expect(
			dcCollectSegmentOccurrences(chain(' '), cwd, chain(' ')).depthFailure,
		).toBeNull();
		expect(
			dcCollectSegmentOccurrences(chain('^ '), cwd, chain('^ ')).depthFailure
				?.reason,
		).toBe(DC_PREFIX_CLOSURE_REASON);
	});

	test('every gate cell refuses it', async () => {
		const row = await matrix.run(chain('^ '));
		expect(row.architect).toBe(DC_PREFIX_CLOSURE_REASON);
		expect(row.coder).toBe(DC_PREFIX_CLOSURE_REASON);
		expect(row.explain.decision).toBe('block');
		expect(row.explain.text).toContain(DC_PREFIX_CLOSURE_REASON);
		expect(row.explainScoped.decision).toBe('block');
	});
});

describe('quoted spans keep a caret literal in the condition tokenizer', () => {
	// Kills: the caret skip applied inside double quotes (T3). The closing
	// quote of `"a^"` was skipped, the quote never closed, and the line read
	// as a syntax error that runs nothing, hiding the body.
	for (const head of [
		'if "a^"==b rd /s /q y',
		'if "a^" == "a^" rd /s /q y',
		'if "x^y"=="x^y" rd /s /q y',
	]) {
		test(`reads the body of: ${head}`, () => {
			const analysis = dcCmdStatementPrefixAnalysis(head);
			expect(analysis.bodies.map((b) => b.body)).toContain('rd /s /q y');
			expect(analysis.exhausted).toBe(false);
		});
	}
});

describe('cmdUncaretLetters', () => {
	// Kills: digits dropped from the decoded class (U1), the `i` flag
	// dropped (U3), and the blank-too / keep-caret / drop-caret variants.
	test('decodes a caret before a letter of either case, a digit or a slash', () => {
		expect(cmdUncaretLetters('c^Md ^A^/^1 ^z^9')).toBe('cMd A/1 z9');
	});

	test('keeps a caret-escaped delimiter and other punctuation', () => {
		expect(cmdUncaretLetters('a^ b x^,y ^&z ^^')).toBe('a^ b x^,y ^&z ^^');
	});

	test('leaves a quoted caret alone and tracks quotes across an escaped quote', () => {
		expect(cmdUncaretLetters('"q^x" ^a')).toBe('"q^x" a');
		// `^"` is an escaped quote: it neither opens nor closes a span, so the
		// following `^b` is still outside quotes and decodes.
		expect(cmdUncaretLetters('^"^b')).toBe('^"b');
	});

	test('a trailing lone caret survives', () => {
		expect(cmdUncaretLetters('abc^')).toBe('abc^');
	});
});

describe('hostShellIsCmd edges', () => {
	// Kills: leaf `.trim()` dropped (H4) and `endsWith('cmd')` (H11).
	test('trims the leaf', () => {
		expect(hostShellIsCmd('C:\\Windows\\System32\\cmd.exe ')).toBe(true);
		expect(hostShellIsCmd(' cmd')).toBe(true);
	});

	test('a name merely ending in cmd is not cmd.exe', () => {
		expect(hostShellIsCmd('C:\\tools\\xcmd.exe')).toBe(false);
		expect(hostShellIsCmd('/usr/bin/powercmd')).toBe(false);
		expect(hostShellIsCmd('bash.cmd')).toBe(false);
		// `.exe` is stripped only as a suffix (kills the unanchored strip)
		expect(hostShellIsCmd('c.exemd')).toBe(false);
		expect(hostShellIsCmd('cmd.exe.exe')).toBe(false);
		expect(hostShellIsCmd('')).toBe(false);
	});
});
