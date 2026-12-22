/**
 * Issue #4077 - destructive verbs hidden inside a command-substitution body.
 *
 * RED at base, GREEN after the fix.
 *
 * The gate's verb-anchored arms only ever see whole segments, and a command
 * substitution body (`$(...)`, backticks) is never a segment, so a recursive
 * delete or a link creation inside one is ALLOWED today (base evidence:
 * `.agents/issue-traces/4072-4077-4082-guard-hardening/repro/probe-base-output.txt`).
 *
 * AC1: a substitution body that is destructive on its own must be blocked in
 * `toolBefore`, and `/swarm guardrail explain` must report the same rule.
 * A single-quoted body is never executed by the shell, so it stays allowed.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import {
	dcCheckJunctionCreation,
	dcCollectSegmentOccurrences,
	dcNormalizeCommand,
} from '../../../../src/hooks/guardrails/destructive-command';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('destructive-substitution-body-');
const SESSION_ID = 'destructive-substitution-body-session';

/** The recursive-delete arm's own reason family. */
const RM_REASON = /recursive delete/i;
/** The link-creation arms' own reason family (junction / symlink / hard link). */
const LINK_REASON = /junction|symlink|symbolic|hard[ -]?link|\blink\b/i;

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

/**
 * Runs one command through the real gate. Returns the block message, or null
 * when the gate allows the command.
 */
async function gateVerdict(
	hooks: ReturnType<typeof createGuardrailsHooks>,
	command: string,
	callID: string,
): Promise<string | null> {
	try {
		await hooks.toolBefore(
			{ tool: 'bash', sessionID: SESSION_ID, callID },
			{ args: { command } },
		);
		return null;
	} catch (error) {
		return (error as Error).message;
	}
}

afterAll(() => {
	removeTreeWithRetry(CWD);
});

/**
 * Hermeticity: the guard under test is the tree copy, resolved relative to
 * this file - never an installed package.
 */
test('the guard under test resolves to the tree copy', () => {
	const repoRoot = path.resolve(import.meta.dir, '../../../..');
	const resolved = path.resolve(
		Bun.fileURLToPath(
			import.meta.resolve('../../../../src/hooks/guardrails/index.ts'),
		),
	);
	expect(resolved.startsWith(path.join(repoRoot, 'src'))).toBe(true);
});

/**
 * Every claim form from #4077. Each body is destructive on its own, so the
 * outer command must be blocked with the same rule the bare body gets.
 */
const SUBSTITUTION_BLOCKS: ReadonlyArray<{
	command: string;
	reason: RegExp;
}> = [
	{
		command: 'echo $(rm -rf ../outside-4077-x)',
		reason: RM_REASON,
	},
	{
		command: 'echo $(ln -s /etc x)',
		reason: LINK_REASON,
	},
	{
		command: 'echo "$(ln -s /etc x)"',
		reason: LINK_REASON,
	},
	{
		command: 'echo `rm -rf ../outside-4077-x`',
		reason: RM_REASON,
	},
	{
		command: 'echo "`rm -rf ../outside-4077-x`"',
		reason: RM_REASON,
	},
	{
		command: 'x=`ln -s /etc lnk`',
		reason: LINK_REASON,
	},
	{
		command: 'echo `cmd /c mklink /J lnk C:/Windows`',
		reason: LINK_REASON,
	},
	{
		command: 'git commit -m "use `ln -s /etc x` here"',
		reason: LINK_REASON,
	},
	{
		command: 'tee >(cat >(rm -rf ../outside-4077-x)) < x',
		reason: RM_REASON,
	},
	{
		command: "bash -c 'tee >(ln -s /etc lnk)'",
		reason: LINK_REASON,
	},
	{
		// Inside a nested substitution, POSIX single quotes also make a
		// backslash literal. The closing quote after `x\` must not be
		// skipped, or the body is never extracted and the rm is missed
		// (PR #4160 re-gate FB-07).
		command: "echo $(rm -rf ../outside-4077-uib01; printf '%s' 'x\\')",
		reason: RM_REASON,
	},
	{
		// An apostrophe inside DOUBLE quotes is literal in bash, so the live
		// substitution after "it's" must still be scanned. Entering
		// single-quote mode at the apostrophe skipped to the next apostrophe
		// and hid the body entirely (PR #4160 closeout FC-2).
		command: 'echo "it\'s $(rm -rf ../outside-4077-fc2)"',
		reason: RM_REASON,
	},
	{
		// Backtick-body guard discriminator: the destructive verb lives IN the
		// backtick body and a later apostrophe-inside-double-quotes breaks the
		// closing-backtick scan when the body scanner enters single-quote
		// mode — the body is then never extracted and no other arm sees the
		// rm (the outer scanner independently detecting an inner $(...) does
		// not apply here; PR #4160 closeout FC-2, review R1).
		command: 'echo `rm -rf ../outside-4077-fc2 "it\'s done"`',
		reason: RM_REASON,
	},
	{
		// Nested form: both the outer and the inner scan must treat the
		// apostrophe as literal so the innermost rm body is re-discovered.
		command: 'echo "$(echo "it\'s $(rm -rf ../outside-4077-fc2)")"',
		reason: RM_REASON,
	},
];

describe('#4077 substitution bodies are blocked by the gate', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { command, reason } of SUBSTITUTION_BLOCKS) {
		test(`the gate blocks a destructive substitution body: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4077-subst');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
			expect(message ?? '').toMatch(reason);
		});
	}
});

/**
 * AC1 explain parity: the dry-run explain surface must reach the same rule
 * for the same commands. `scope_unevaluated` is not a rule decision - it is
 * the "no --scope given" placeholder - so it does not satisfy parity.
 */
const EXPLAIN_PARITY_BLOCKS: ReadonlyArray<{
	command: string;
	reason: RegExp;
}> = [
	{
		command: 'echo $(rm -rf ../outside-4077-x)',
		reason: RM_REASON,
	},
	{
		command: 'echo `rm -rf ../outside-4077-x`',
		reason: RM_REASON,
	},
	{
		command: 'tee >(cat >(rm -rf ../outside-4077-x)) < x',
		reason: RM_REASON,
	},
	{
		// A substitution-carried LINK creation must report the link rule.
		command: 'echo $(ln -s /etc x)',
		reason: LINK_REASON,
	},
];

describe('#4077 explain parity for substitution bodies', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { command, reason } of EXPLAIN_PARITY_BLOCKS) {
		test(`guardrail explain reports the destructive rule: ${command}`, async () => {
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toMatch(reason);
			expect(explained).not.toMatch(/scope_unevaluated/);
		});
	}
});

describe('#4077 substitution bodies that stay allowed', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	/**
	 * AC1 allow rows: a substitution body with no destructive verb is not a
	 * destructive command, and an in-cwd literal link target stays allowed.
	 */
	const ALLOWED: ReadonlyArray<string> = [
		'echo $(pwd)',
		'echo `date`',
		"git commit -m 'use `ln -s` here'",
		'echo $(ln -s ./ok lnk)',
		// Same single-quote/backslash shape as the blocking row above, but
		// no destructive verb: the scanner fix must not over-block.
		"echo $(printf '%s' 'x\\')",
		// FC-2 allow control: an apostrophe inside double quotes with a
		// harmless substitution body stays allowed. Oracle scope: this pins
		// NON-OVER-BLOCKING (the quote-aware span handling must not turn the
		// apostrophe shape into a fail-closed refusal); extraction itself is
		// proven by the FC-2 block rows above.
		"echo \"it's $(printf '%s' ok)\"",
	];

	for (const command of ALLOWED) {
		test(`the gate allows a harmless substitution body: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4077-allow');
			expect(message).toBeNull();
		});
	}

	/**
	 * A single-quoted body is never executed by the shell, so it must not be
	 * read as a destructive command. A generic fail-closed refusal is
	 * tolerated; a destructive-verb refusal is not.
	 */
	test('the gate does not read a single-quoted body as a destructive command', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(
			hooks,
			"git commit -m 'rm -rf ../outside-4077-x'",
			'c4077-squote',
		);
		if (message !== null) {
			expect(message).not.toMatch(RM_REASON);
			expect(message).not.toMatch(LINK_REASON);
		}
	});
});

/**
 * #4160 S-01 — an escaped-backtick nested-substitution body. Bash re-parses the
 * seeded outer body as a command and executes the substitution hidden inside it
 * (`echo \`echo \`rm -rf X\`` runs the inner rm — the innermost command is the rm).
 * The gate's extraction could not re-discover a nested body whose closer is
 * itself escaped, so the nested rm used to be invisible and the command
 * ALLOWED. The first fix refused every body holding an escaped backtick, which
 * also refused `$( … \` … )` bodies where the backtick is a literal (PR #4160,
 * FP-01). Now a backtick body is de-escaped one level when extracted, exactly
 * as bash does before re-parsing it, so the nested rm is found and judged by
 * the recursive-delete arm itself.
 */
describe('#4160 S-01 escaped-backtick nested substitution', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	test('the gate judges the rm inside a nested backtick substitution', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(
			hooks,
			'echo `echo \\`rm -rf ../outside-4077-s01\\``',
			'c4160-s01',
		);
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
		expect(message ?? '').toMatch(RM_REASON);
	});

	test('the gate still blocks the simple backtick destructive body', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(
			hooks,
			'echo `rm -rf ../outside-4077-s01b`',
			'c4160-s01-simple',
		);
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(RM_REASON);
	});
});

/**
 * PC-14 controls: a PowerShell default item type that is NOT a link type
 * leaves the invocation un-armed. The direct junction seam's base verdict for
 * both commands below is `null`, and the base GATE verdict is `allow` (both
 * recorded at base); the pin is that the junction/symlink reason must never
 * appear for a File or Directory default - another layer may refuse the
 * command, the LINK rule may not.
 */
describe('#4077 a non-link default item type never arms the link rule', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	const NON_LINK_DEFAULTS: ReadonlyArray<string> = [
		"$PSDefaultParameterValues['New-Item:ItemType']='File'; New-Item -Path l -Value ../outside-4072-f",
		"$PSDefaultParameterValues['New-Item:ItemType']='Directory'; New-Item -Path l -Value ../outside-4072-f",
	];

	for (const command of NON_LINK_DEFAULTS) {
		test(`the link rule is not armed for a non-link default: ${command}`, async () => {
			const verdict = dcCheckJunctionCreation(dcNormalizeCommand(command), CWD);
			expect(verdict ?? '').not.toMatch(LINK_REASON);
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4077-nonlink');
			expect(message ?? '').not.toMatch(LINK_REASON);
		});
	}
});

/**
 * FC-2 scanner-level extraction oracle (PR #4160 closeout, review R1): the
 * backtick-body scanner's quote guard is what finds the CLOSING backtick
 * when the body contains an apostrophe inside double quotes. A gate refusal
 * cannot prove THIS loop extracted the body, so assert the extraction
 * directly through the public collector: the exact backtick body must
 * appear as an 'uncertain' occurrence. Harmless body, no nested
 * substitution — nothing else can produce this segment. This assertion is
 * RED when the backtick-body quote guard alone is reverted.
 */
describe('#4160 FC-2 backtick-body extraction oracle', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	test('a dquoted apostrophe inside a backtick body does not hide the body', () => {
		const command = 'echo `echo "it\'s fine"`';
		const collected = dcCollectSegmentOccurrences(command, CWD, command);
		const extracted = collected.occurrences.find(
			(o) => o.resolveFrom === 'uncertain' && o.segment === 'echo "it\'s fine"',
		);
		expect(extracted).toBeDefined();
	});
});
