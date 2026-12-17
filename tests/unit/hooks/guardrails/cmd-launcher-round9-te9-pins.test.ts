/**
 * PR #4160 round 9, Stage B (te9) pins.
 *
 * - bypass rows: a loop whose hidden statement sits behind a `""#x` statement
 *   (normalization collapses `""`, so the normalized text has a `#` that
 *   starts a word and bash has none) and whose statement spells a word with
 *   an empty quote pair. Refused on the architect gate, the coder gate and
 *   the cmd.exe `shell` gate. Killed by: dropping every raw-copy push.
 * - collector pins: when the raw and normalized readings differ, the raw
 *   reading's copies are pushed as written AND normalized (kills dropping
 *   either push), and a raw reading that is not trusted to be bash's text
 *   does not blank a comment (kills passing `true` to the raw reading).
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
	dcCollectSegmentOccurrences,
	dcNormalizeCommand,
} from '../../../../src/hooks/guardrails/destructive-command';
import { resetObservedHostShell } from '../../../../src/hooks/shell-executor-context';
import { gateOnCmdHost } from '../../../helpers/cmd-host-gate';
import { createDestructiveGateMatrix } from '../../../helpers/destructive-gate-matrix';

const matrix = createDestructiveGateMatrix('cmd-launcher-r9-te9-');
afterAll(() => matrix.dispose());
afterEach(() => resetObservedHostShell());

const REFUSED =
	/unresolvable shell variable|"acknowledge-spec-drift" is a human-only swarm command/;

const BYPASS_ROWS: string[] = [
	'for c in run; do echo; ""#x; bunx opencode-swarm $c acknowledge-spec""-drift\ndone',
	'for c in run; do echo; ""#x; bunx opencode-swarm $c ""acknowledge-spec-drift\ndone',
	'for c in run; do echo; ""#x; "bunx" opencode-swarm $c acknowledge-spec-drift\ndone',
	'for c in run; do echo; ""#x; bunx opencode-swarm ""$c acknowledge-spec-drift\ndone',
	'for c in run; do echo; ""#x; bunx opencode-swarm $c "acknowledge-spec-drift"\ndone',
	'for c in acknowledge-spec-drift; do echo; ""#x; bunx opencode-swarm ru""n $c\ndone',
	'for c in acknowledge-spec-drift; do echo; ""#x; bun""x opencode-swarm run $c\ndone',
];

describe('a hidden statement is refused on every gate', () => {
	for (const command of BYPASS_ROWS) {
		test(JSON.stringify(command), async () => {
			const row = await matrix.run(command);
			const shell = await gateOnCmdHost(matrix.workspace, command);
			for (const message of [row.architect, row.coder, shell]) {
				expect(message).not.toBeNull();
				expect(message).toMatch(REFUSED);
			}
		});
	}
});

describe('the raw reading is pushed as written and normalized', () => {
	const raw =
		'for c in acknowledge-spec-drift; do echo; ""#x; bunx opencode-swarm ru""n $c\ndone';
	const collected = () =>
		dcCollectSegmentOccurrences(dcNormalizeCommand(raw), process.cwd(), raw);
	test('the as-written copy is an occurrence', () => {
		expect(collected().occurrences.map((o) => o.segment)).toContain(
			'bunx opencode-swarm ru""n acknowledge-spec-drift',
		);
	});
	test('the normalized copy is an occurrence', () => {
		expect(collected().occurrences.map((o) => o.segment)).toContain(
			'bunx opencode-swarm run acknowledge-spec-drift',
		);
	});
	test('and no variable resolves (the normalized reading is unread)', () => {
		expect([...collected().loopResolvedVars]).toEqual([]);
	});
});

describe('a raw reading that differs from the normalized one blanks nothing', () => {
	test('a comment normalization changes leaves no copy of the body', () => {
		const raw = 'for c in build test; do npm run $c; done # ｘ';
		const collected = dcCollectSegmentOccurrences(
			dcNormalizeCommand(raw),
			process.cwd(),
			raw,
		);
		const segments = collected.occurrences.map((o) => o.segment);
		expect(segments).not.toContain('npm run build');
		expect(segments).not.toContain('npm run test');
		expect([...collected.loopResolvedVars]).toEqual([]);
	});
});
