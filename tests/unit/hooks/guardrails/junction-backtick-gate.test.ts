/**
 * Issue #4065 - the backtick-kept link-creation pass, through the gate and
 * guardrail explain, and its New-Item item-type decoding.
 *
 * The gate and explain normalize a command by stripping every backtick pair
 * before they split it, so a POSIX `...` substitution link target reads as
 * a literal in-cwd word. dcCheckJunctionCreationBacktickForm re-runs the link
 * check on the command with its backticks kept, over the same segment set
 * (dcCollectSegmentOccurrences). Split from junction-variable-target.test.ts
 * and junction-new-item-grammar.test.ts for the FR-006 500-line cap.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { dcCheckJunctionCreationBacktickForm } from '../../../../src/hooks/guardrails/destructive-command';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('junction-backtick-gate-');
const SESSION_ID = 'junction-backtick-gate-session';

const OUTSIDE_REASON =
	/^BLOCKED: Junction\/symlink creation targeting path outside working directory: New-Item target "\.\.\/outside-4065"/;
const UNVERIFIABLE_REASON =
	/^BLOCKED: Junction\/symlink creation could not be verified: a New-Item command /;

function defaultConfig(): GuardrailsConfig {
	return {
		enabled: true,
		max_tool_calls: 200,
		max_duration_minutes: 30,
		idle_timeout_minutes: 60,
		max_repetitions: 10,
		max_consecutive_errors: 5,
		warning_threshold: 0.75,
		profiles: undefined,
		block_destructive_commands: true,
	};
}

afterAll(() => {
	removeTreeWithRetry(CWD);
});

describe('backtick-kept link creation through the gate and explain (#4065)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	// PR review C1: normalization strips backtick pairs before the segment
	// checks, so a POSIX `...` substitution target reached the check as a
	// literal in-cwd word and the gate allowed these.
	const BACKTICK_FORMS = [
		'ln -s `echo /etc` lnk',
		'ln -s `printf ../x` lnk',
		'l``n -s `echo /etc` lnk',
		'echo ok; ln -s `echo /etc` lnk',
		'bash -c "ln -s `echo /etc` lnk"',
		'mklink /J lnk `echo C:/Windows`',
		'New-Item -ItemType Junction -Path lnk -Target `echo /etc`',
		// Review round P1: the backtick-kept pass uses the gate's own segment
		// builder, so process-substitution bodies, chdir wrappers, and
		// `time -o` tails are checked too.
		'cat >(ln -s `echo /etc` lnk)',
		'cat <(ln -s `echo /etc` lnk)',
		'cd sub && ln -s `echo /etc` lnk',
		'pushd sub && ln -s `echo /etc` lnk',
		'/usr/bin/time -o r.txt ln -s `echo /etc` lnk',
		// Review round P2: an escaped link type is still a link type.
		'New-Item -ItemType `Junction -Path lnk -Target `echo /etc`',
	];
	for (const command of BACKTICK_FORMS) {
		test(`the gate and explain block a backtick target: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await expect(
				hooks.toolBefore(
					{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt' },
					{ args: { command } },
				),
			).rejects.toThrow(/creation with an unresolvable target/);
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toContain('destructive_block: junction creation');
		});
	}

	test('the gate still allows an in-cwd link next to an unrelated backtick', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt-ok' },
			{ args: { command: 'ln -s ./sub lnk && echo `date`' } },
		);
	});

	// Review round P2: PowerShell decodes `` `D `` to `D`, so an escaped
	// non-link type is not an unprovable one when the command's only backtick
	// is that escape (single-quoted, bash passes it to PowerShell unchanged).
	test('the gate allows New-Item with an escaped Directory type', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt-dir' },
			{
				args: {
					command:
						"powershell -Command 'New-Item -ItemType `Directory -Path d'",
				},
			},
		);
	});

	test('the gate blocks an escaped Junction type to an outside target', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt-j' },
				{
					args: {
						command:
							'New-Item -ItemType `Junction -Path lnk -Target ../outside-4065',
					},
				},
			),
		).rejects.toThrow(/targeting path outside working directory: New-Item/);
	});

	// Explain shares the gate's segment builder (dcCollectSegmentOccurrences)
	// and refuses where the gate refuses: an unwrap past the bound in the
	// whole command, or (with the destructive_block prefix) in a procsub body.
	test('guardrail explain refuses an unwrap past the bound like the gate', async () => {
		const chain = Array(70).fill('sudo').join(' ');
		const whole = await handleGuardrailExplain(CWD, [
			`${chain} ln -s ./sub lnk`,
		]);
		expect(whole).toMatch(/\| *BLOCKED: shell wrapper nesting exceeds/);
		const body = await handleGuardrailExplain(CWD, [
			`cat >(${chain} ln -s ./sub lnk)`,
		]);
		expect(body).toContain('destructive_block: BLOCKED: shell wrapper nesting');
	});

	// The kept form can nest deeper than the normalized one: `su``do` is
	// `sudo` to POSIX but `su`do` after normalization.
	test('the gate fails closed when the backtick-kept form exceeds the unwrap bound', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const command = `${Array(70).fill('su``do').join(' ')} ln -s ./sub lnk`;
		await expect(
			hooks.toolBefore(
				{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt-depth' },
				{ args: { command } },
			),
		).rejects.toThrow(
			/with its backticks kept, the command nests shell wrappers/,
		);
	});

	// Review round P2-fix: these were allowed while the item type was decoded
	// whenever it held a backtick. Under bash a backtick pair is a command
	// substitution (bash runs it first, also inside a double-quoted -Command).
	const SUBSTITUTED_TYPES = [
		'powershell -Command "New-Item -ItemType `printf Junction` -Path l -Target ../outside-4065"',
		'powershell -Command "New-Item -ItemType `cat t` -Path l -Target ../outside-4065"',
		'New-Item -ItemType `printf Junction` -Path l -Target ../outside-4065',
		'powershell -Command "New-Item -ItemType Directory`printf X` -Path d"',
		// A substitution whose decoded word IS a real-type prefix: coreutils
		// `dir` prints `Junction` when that file exists (verified: bash then
		// PowerShell -WhatIf reports "Create Junction"); `d` is a function.
		'New-Item -ItemType `dir Junction` -Path l -Target ../outside-4065',
		'd(){ echo Juncti; }; New-Item -ItemType `d`i -Path l -Target ../outside-4065',
		// Two backticks can always be a substitution, even an escaped type's.
		'New-Item -ItemType `Directory -Path x`y',
	];
	for (const command of SUBSTITUTED_TYPES) {
		test(`the gate and explain block a substituted item type: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			await expect(
				hooks.toolBefore(
					{ tool: 'bash', sessionID: SESSION_ID, callID: 'c4065-bt-type' },
					{ args: { command } },
				),
			).rejects.toThrow(/^BLOCKED: Junction\/symlink creation /);
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toContain('destructive_block: junction creation');
		});
	}
});

// Review round P2: the backtick-kept pass decodes PowerShell escapes in the
// item type, so an escaped type is read as the type it spells, but only when
// the command has that one backtick and the decoded value is a real item
// type (prefix). The special escapes (lowercase `n, `t, `e, ...) stay
// encoded and fail closed.
describe('New-Item arm - escaped item type in the backtick-kept pass (#4065)', () => {
	test('an escaped non-link type is not a link', () => {
		for (const command of [
			'New-Item -ItemType `Directory -Name x',
			'New-Item -ItemType `File -Path x -Value ../outside-4065',
		]) {
			expect(dcCheckJunctionCreationBacktickForm(command, CWD)).toBeNull();
		}
	});

	test('an escaped link type is still a link type', () => {
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType `Junction -Path lnk -Target ../outside-4065',
				CWD,
			) ?? '',
		).toMatch(OUTSIDE_REASON);
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType `Junction -Path lnk',
				CWD,
			) ?? '',
		).toMatch(UNVERIFIABLE_REASON);
	});

	test('a special escape stays encoded and fails closed', () => {
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType `nDirectory -Path lnk -Target ../outside-4065',
				CWD,
			) ?? '',
		).toMatch(OUTSIDE_REASON);
		// `f is a form feed, not the `f` that would be a prefix of `file`.
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType `f -Path x',
				CWD,
			) ?? '',
		).toMatch(UNVERIFIABLE_REASON);
	});

	test('a decoded value that is no real item type stays unprovable', () => {
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType Directory`X -Path d',
				CWD,
			) ?? '',
		).toMatch(UNVERIFIABLE_REASON);
	});
	// Review round P2-fix: a backtick in the item type is decoded only to
	// prove a real item type, and only when it is the command's one backtick.
	// Otherwise the type is unprovable (a link).
	test('a decoded value that is no item type is a link type', () => {
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType `printf Junction` -Path l -Target ../outside-4065',
				CWD,
			) ?? '',
		).toMatch(OUTSIDE_REASON);
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType Directory`printf X` -Path d',
				CWD,
			) ?? '',
		).toMatch(UNVERIFIABLE_REASON);
		// With a second backtick, even a real-type prefix stays unprovable.
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType `dir Junction` -Path l -Target ../outside-4065',
				CWD,
			) ?? '',
		).toMatch(OUTSIDE_REASON);
		// A decoded prefix of a real type keeps the normal prefix rule.
		expect(
			dcCheckJunctionCreationBacktickForm(
				'New-Item -ItemType `Dir -Path d',
				CWD,
			),
		).toBeNull();
	});
});
