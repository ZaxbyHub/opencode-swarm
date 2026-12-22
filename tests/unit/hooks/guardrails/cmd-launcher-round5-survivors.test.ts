/**
 * PR #4160 Stage B round 5 (test engineer): pins for round-5 launcher and
 * `start` logic that the coder's mutant set left alive. Every row passes at
 * da6b418b1; each group names the mutant it kills. Four-cell verdicts through
 * the shared gate matrix, plus direct calls on the `start` head, which is
 * where the anchor mutants are visible without the matrix's other readers
 * masking them. No mocks, no clocks.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { dcCmdStatementPrefixAnalysis } from '../../../../src/hooks/guardrails/cmd-delete-grammar';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r5-survivors-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

/** The `shell` tool on a cmd.exe host: the command is cmd.exe text. */
const cmdHost = (command: string) => gateOnCmdHost(matrix.workspace, command);

const RD = 'rd /s /q ..\\outside-x';
const RD_MSYS = 'rd //s //q ..\\outside-x';
const RD_REASON = /^BLOCKED: Recursive delete target "\.\.?[\\/]outside-x"/;

async function expectRefused(command: string, reason: RegExp) {
	const row = await matrix.run(command);
	expect(row.architect).toMatch(reason);
	expect(row.coder).toMatch(reason);
	expect(row.explain.decision).toBe('block');
	expect(row.explainScoped.decision).toBe('block');
}

describe('${COMSPEC:-…} default word holding a blank', () => {
	// Kills: the default word read as `[^}\s]*` (B14). A Windows path with a
	// blank (`C:\Program Files\…`) is the usual default word; the expansion
	// is COMSPEC whenever COMSPEC is set, whatever the word holds.
	for (const head of [
		'${COMSPEC:-C:\\Program Files\\x\\cmd.exe} //c',
		'${COMSPEC:-a b} //c',
		'${COMSPEC:=a b c} //c',
	]) {
		test(`MSYS rd behind: ${head}`, async () => {
			await expectRefused(`${head} ${RD_MSYS}`, RD_REASON);
		});
	}
});

describe('a single-quoted binary path may hold a double quote', () => {
	// Kills: the single-quoted alternative narrowed to `[^'"]*` (B17). Inside
	// bash single quotes a `"` is literal; the leaf check still decides.
	test('rd behind', async () => {
		await expectRefused(`'C:\\a"b\\cmd.exe' /c ${RD}`, RD_REASON);
	});
});

describe('the whole-text launcher reading keeps the closure item context', () => {
	// Kills: `add(wholeLauncher, null, …)` for `ctx` (C2). `env -C ..` moves
	// the cwd; the relative target `outside-x` is outside the workspace only
	// from there. The `;` makes the segment split cut the launcher, so only
	// the whole-text reading carries it.
	test('env -C .. then a `;` launcher in a cmd payload', async () => {
		await expectRefused(
			"env -C .. cmd //c 'cmd;/c rd //s //q outside-x'",
			/^BLOCKED: Recursive delete target "\.\.?[\\/]outside-x"/,
		);
	});
});

describe('the top-level whole-text launcher reads the normalized command', () => {
	// Kills: the top-level reading fed the raw text instead of the normalized
	// command (C8). A caret inside the binary only disappears there. Round 7:
	// cmd.exe drops the `^` and takes `;` as a blank, so each of these ran
	// `echo` on cmd.exe; Git Bash runs `cm^d` (or a bare `cmd`) and then the
	// directory `/c`, so in bash text there is no launcher to read.
	for (const head of ['cm^d;/c', 'c^md;/c', '"cmd";/c']) {
		test(`rd behind, on a cmd.exe host: ${head}`, async () => {
			expect(await cmdHost(`${head} ${RD}`)).toMatch(RD_REASON);
		});
		test(`no launcher in bash text: ${head}`, async () => {
			const row = await matrix.run(`${head} ${RD}`);
			expect([row.architect, row.coder]).toEqual([null, null]);
			expect(row.explain.decision).toBe('allow');
			expect(row.explainScoped.decision).toBe('allow');
		});
	}
});

describe("Git's start script: the usr/bin/start anchor", () => {
	const BODY = 'rd /s /q ..\\outside-x';
	function peeled(head: string): boolean {
		return dcCmdStatementPrefixAnalysis(`${head} //b ${BODY}`).startPeeled;
	}

	// Kills: `usr` optional in the double-quoted (S1) / single-quoted (S2)
	// alternatives, the separator after `usr` optional in each alternative
	// (S4, S5, S6), `usr\w*` (S26), and a lost prefix anchor in the quoted
	// alternatives (S16, S17).
	test('a path that merely resembles usr/bin/start is another program', () => {
		for (const head of [
			'usrbin/start',
			'"usrbin/start"',
			"'usrbin/start'",
			'usrx/bin/start',
			'/usrx/bin/start',
			'"usrx/bin/start"',
			"'/opt/usrx/bin/start'",
			'xusr/bin/start',
			'"xusr/bin/start"',
			"'xusr/bin/start'",
			'/usr/binx/start',
			'"bin/start"',
			"'./bin/start'",
			'"/opt/bin/start"',
			'/usr/bin/start.exe',
		]) {
			expect({ head, peeled: peeled(head) }).toEqual({ head, peeled: false });
		}
	});

	// Kills: either separator of the anchor read as `/` only or `\` only, in
	// each of the three alternatives (S7..S14), which no mixed-separator row
	// exercised.
	test('either separator, mixed, in every alternative', () => {
		for (const head of [
			'usr\\bin/start',
			'usr/bin\\start',
			'/c/Git/usr\\bin/start',
			'"usr\\bin/start"',
			'"usr/bin\\start"',
			"'usr\\bin/start'",
			"'usr/bin\\start'",
			'"C:\\Git\\usr\\bin\\start"',
			"'C:\\Git\\usr\\bin\\start'",
			'C:\\Git\\usr\\bin\\start',
			'"/USR/BIN/START"',
			"'/Usr/Bin/Start'",
		]) {
			expect({ head, peeled: peeled(head) }).toEqual({ head, peeled: true });
		}
	});

	// Kills: the lookahead after `start` narrowed to a blank (S19): a switch
	// glued to the word (`start/b`, `start//b`) runs like `start /b`.
	test('a switch glued to the head still peels', () => {
		for (const head of [
			'/usr/bin/start/b',
			'/usr/bin/start//b',
			'"/usr/bin/start"/b',
			"'/usr/bin/start'//b",
			'C:\\Git\\usr\\bin\\start/b',
		]) {
			const analysis = dcCmdStatementPrefixAnalysis(`${head} ${BODY}`);
			expect({ head, peeled: analysis.startPeeled }).toEqual({
				head,
				peeled: true,
			});
		}
	});
});
