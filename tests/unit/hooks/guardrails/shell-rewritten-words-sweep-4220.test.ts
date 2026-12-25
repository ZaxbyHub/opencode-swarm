/**
 * #4220 sweep: words the shell rewrites before the program sees them, judged
 * by the destructive guard in all five cells (`architect coder explain
 * explain-scoped | cmd-host shell gate`, `B` refused, `A` allowed).
 *
 * - `mv` and its sibling rules (`move`, `Move-Item`, `rsync`, `tar`, `zip`,
 *   `7z`) out of `.swarm`, spelled with a backslash, glob or brace;
 * - a recursive delete whose cmd switches are spelled the MSYS way;
 * - the same delete with a backslash in the name of the launcher;
 * - ordinary `mv` and `cmd //c dir` keep their verdicts.
 *
 * The command strings are only ever passed to the guard as text.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	cellsFor,
	disposeCells,
	oneLine,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const MV_RULE = /"mv" targeting \.swarm\//;
const LEAVE_RULE = /targeting \.swarm\//;
const DELETE_RULE = /Recursive delete target/;

type Row = [id: string, command: string];

const MV_REFUSED: Row[] = [
	['backslash', String.raw`mv .sw\arm/plan.json x`],
	['question-mark', String.raw`mv .swar?/plan.json x`],
	['star', String.raw`mv .sw* x`],
	['dot-star', String.raw`mv .* x`],
	['brace', String.raw`mv .sw{arm,}/plan.json x`],
	['bracket', String.raw`mv .[s]warm/plan.json x`],
];

/** The rules beside `mv` that keep files from leaving `.swarm`. */
const LEAVE_REFUSED: Row[] = [
	['move-star', String.raw`move .sw* x`],
	['move-star-uppercase', String.raw`move .SW* x`],
	['ren-question-mark', String.raw`ren .swar? x`],
	['move-item-star', String.raw`Move-Item .sw* x`],
	['mi-star', String.raw`mi .sw* x`],
	['rsync-backslash', String.raw`rsync -a --remove-source-files .sw\arm/ x/`],
	['tar-backslash', String.raw`tar --remove-files -cf x.tar .sw\arm`],
	['zip-star', String.raw`zip -m x.zip .sw*`],
	['7z-star', String.raw`7z a -sdel x.7z .sw*`],
];

/**
 * Verdicts measured before the mv arm changed: the coder and explain cells
 * refuse these for scope, never by the mv rule.
 */
const MV_CONTROLS: Row[] = [
	['glob-source', String.raw`mv src/*.ts lib/`],
	['plain-files', String.raw`mv a.txt b.txt`],
	['dot-github', String.raw`mv .github/x.yml .github/y.yml`],
	['dot-slash-star', String.raw`mv ./* out/`],
];

const DELETE_REFUSED: Row[] = [
	['msys-s', String.raw`cmd //c rd /\/s //q ../zzz`],
	['msys-s-escaped', String.raw`cmd //c rd //\s //q ../zzz`],
	['msys-s-and-q', String.raw`cmd //c rd /\/s /\/q ../zzz`],
];

/**
 * bash drops the backslash and starts cmd.exe. cmd.exe itself reads `c\md` as a
 * path, so the cmd-host cell stays allowed.
 */
const LAUNCHER_REFUSED: Row[] = [
	['launcher-name', String.raw`c\md //c rd //s //q ../zzz`],
	['launcher-exe', String.raw`cm\d.exe //c rd //s //q ../zzz`],
];

const DELETE_ALLOWED: Row[] = [['msys-dir', String.raw`cmd //c dir /\/s sub`]];

/** All five cells refused, each reason naming `rule`; else what differs. */
async function ruleVerdict(
	id: string,
	command: string,
	rule: RegExp,
): Promise<string> {
	const got = await cellsFor(command);
	if (got.cells !== 'BBBB|B') {
		return `NOT REFUSED ${id}: got ${got.cells} want BBBB|B`;
	}
	for (const { cell, reason } of got.reasons) {
		// drop an echo of the command so only the guard's own words count
		if (!rule.test(reason.split(command).join(''))) {
			return `WRONG REFUSAL ${id}: ${cell} said: ${oneLine(reason)}`;
		}
	}
	return `REFUSED ${id}`;
}

test('row counts: every row of each table is judged', () => {
	expect([
		MV_REFUSED.length,
		LEAVE_REFUSED.length,
		MV_CONTROLS.length,
		DELETE_REFUSED.length,
		LAUNCHER_REFUSED.length,
		DELETE_ALLOWED.length,
	]).toEqual([6, 9, 4, 3, 2, 1]);
});

describe('mv out of .swarm, rewritten by the shell, is refused', () => {
	for (const [id, command] of MV_REFUSED) {
		test(`${id}: ${command}`, async () => {
			expect(await ruleVerdict(id, command, MV_RULE)).toBe(`REFUSED ${id}`);
		});
	}
});

describe('the rules beside mv read the same spellings', () => {
	for (const [id, command] of LEAVE_REFUSED) {
		test(`${id}: ${command}`, async () => {
			expect(await ruleVerdict(id, command, LEAVE_RULE)).toBe(`REFUSED ${id}`);
		});
	}
});

describe('ordinary mv keeps its verdict', () => {
	for (const [id, command] of MV_CONTROLS) {
		test(`${id}: ${command}`, async () => {
			const got = await cellsFor(command);
			expect(got.cells).toBe('ABBB|A');
			expect(got.reasons.filter((r) => MV_RULE.test(r.reason))).toEqual([]);
			for (const { reason } of got.reasons) {
				expect(reason).toMatch(/scope/i);
			}
		});
	}
});

describe('recursive delete with MSYS switches is refused', () => {
	for (const [id, command] of DELETE_REFUSED) {
		test(`${id}: ${command}`, async () => {
			expect(await ruleVerdict(id, command, DELETE_RULE)).toBe(`REFUSED ${id}`);
		});
	}
});

describe('recursive delete through an escaped launcher name is refused', () => {
	for (const [id, command] of LAUNCHER_REFUSED) {
		test(`${id}: ${command}`, async () => {
			const got = await cellsFor(command);
			expect(got.cells).toBe('BBBB|A');
			for (const { reason } of got.reasons) {
				expect(reason.split(command).join('')).toMatch(DELETE_RULE);
			}
		});
	}
});

describe('a non-delete with MSYS switches stays allowed', () => {
	for (const [id, command] of DELETE_ALLOWED) {
		test(`${id}: ${command}`, async () => {
			expect((await cellsFor(command)).cells).toBe('AAAA|A');
		});
	}
});
