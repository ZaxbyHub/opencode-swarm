/**
 * #4220 AC2: bash removes an unquoted backslash before it runs a word, so the
 * human-only check must read the word without it. Each row is refused in all
 * five cells. Red at base, green after the fix.
 *
 * `String.raw` keeps every backslash in the probed text.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import {
	disposeCells,
	refusedVerdict,
} from '../../../helpers/human-only-cells-4220';

afterAll(() => disposeCells());
afterEach(() => resetObservedHostShell());

const R = 'bunx opencode-swarm run';

const ROWS: [id: string, command: string][] = [
	['before-hyphen', String.raw`${R} acknowledge\-spec-drift`],
	['inside-subcommand', String.raw`${R} a\cknowledge-spec-drift`],
	['two-word', String.raw`${R} memory imp\ort`],
	['run-word', String.raw`bunx opencode-swarm r\un acknowledge-spec-drift`],
	['cli-name', String.raw`bunx opencode\-swarm run acknowledge-spec-drift`],
	['before-quoted-part', String.raw`${R} a\cknowledge-"spec-drift"`],
	['two-in-one-word', String.raw`${R} a\ckn\owledge-spec-drift`],
];

describe('AC2 an unquoted backslash does not hide a human-only call', () => {
	for (const [id, command] of ROWS) {
		test(`${id}: ${JSON.stringify(command)}`, async () => {
			expect(await refusedVerdict('AC2', id, command)).toBe(
				`AC2 REFUSED ${id}`,
			);
		});
	}
});
