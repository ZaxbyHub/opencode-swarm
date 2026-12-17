/**
 * Issue #4082 - cmd.exe statement prefixes hide a destructive verb from the
 * guard's verb-anchored arms.
 *
 * RED at base, GREEN after the fix.
 *
 * `@`, a leading redirect (`>nul`, `2>nul`), `if`, `for ... do`, `start` and
 * a parenthesized block all put the destructive verb somewhere other than the
 * first word, so the guard reads the wrong head and ALLOWS the command today
 * (base evidence:
 * `.agents/issue-traces/4072-4077-4082-guard-hardening/repro/probe-base-output.txt`).
 *
 * AC2: a destructive verb reached through a cmd.exe statement prefix must get
 * the SAME block as the bare verb in `toolBefore` AND in
 * `/swarm guardrail explain`; a benign cmd statement must not be blocked.
 *
 * Wave 3 (PC-8 / PC-12 / PC-13):
 * - the destructive `if` / `for` rows assert the BARE VERB'S OWN rule family
 *   (a parse-failure refusal is no longer an accepted substitute);
 * - the `if <comparison>` shapes are covered (PC-13);
 * - redirect preservation is pinned through the gate AND explain (PC-12).
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import {
	dcCheckJunctionCreation,
	dcNormalizeCommand,
} from '../../../../src/hooks/guardrails/destructive-command';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('cmd-statement-prefix-');
const SESSION_ID = 'cmd-statement-prefix-session';

/** The link-creation arm's own reason family. */
const LINK_REASON = /junction|symlink|symbolic|hard[ -]?link|\blink\b/i;
/** The recursive-delete arm's own reason family (rm, rmdir / rd). */
const RM_REASON = /recursive delete|windows recursive directory delete/i;
/** The recursive FILE-delete arm's own reason family (`del /s`). */
const DEL_REASON = /recursive file delete|recursive delete/i;
/** The write-authority layer's own reason family (an out-of-scope write). */
const WRITE_REASON =
	/WRITE BLOCKED|AUTHORITY_ROOT_ESCAPE|not authorised to write|scope_violation/i;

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

/** The explain surface's verdict class: 'allow' or 'block'. */
function explainVerdictClass(explained: string): 'allow' | 'block' {
	// TI-04: a missing or unrecognized decision cell is NOT a block verdict —
	// fail the assertion loudly instead of letting a block-side parity row
	// pass on a surface that never emitted a decision.
	const decision = /\| *Decision *\| *(\w+)/i
		.exec(explained)?.[1]
		?.toLowerCase();
	if (decision !== 'allow' && decision !== 'block') {
		throw new Error(
			`explain surface emitted no parseable decision row: ${explained.slice(0, 200)}`,
		);
	}
	return decision;
}

/**
 * The explain surface's firing rule (the text after the Firing Rule cell).
 */
function explainFiringRule(explained: string): string {
	return /\| *Firing Rule *\| *([^\n|]*)/i.exec(explained)?.[1]?.trim() ?? '';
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
 * The still-allowed cmd.exe prefix forms. `rd` and `del` target an outside
 * path so the block reason stays attributable to the guard's own
 * recursive-delete arm rather than to the file-authority containment layer.
 */
const PREFIX_BLOCKS: ReadonlyArray<{
	command: string;
	reason: RegExp;
}> = [
	{
		command: '@mklink /J lnk ../outside-4082-x',
		reason: LINK_REASON,
	},
	{
		command: '>nul mklink /J lnk ../outside-4082-x',
		reason: LINK_REASON,
	},
	{
		command: '2>nul mklink /J lnk ../outside-4082-x',
		reason: LINK_REASON,
	},
	{
		command: 'start /b /wait cmd /c mklink /J lnk ../outside-4082-x',
		reason: LINK_REASON,
	},
	{
		command: '@rd /s /q ../outside-4082-x',
		reason: RM_REASON,
	},
	{
		command: '>nul rd /s /q ../outside-4082-x',
		reason: RM_REASON,
	},
	{
		command: 'start /b cmd /c rd /s /q ../outside-4082-x',
		reason: RM_REASON,
	},
	{
		command: '>nul del /s /f /q ../outside-4082-x',
		reason: DEL_REASON,
	},
];

describe('#4082 cmd.exe statement prefixes are unwrapped by the gate', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { command, reason } of PREFIX_BLOCKS) {
		test(`the gate blocks a prefixed destructive verb: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-prefix');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
			expect(message ?? '').toMatch(reason);
		});
	}
});

/**
 * AC2 explain parity: the dry-run explain surface must reach the SAME rule
 * as the bare verb for each prefix family. `scope_unevaluated` is the "no
 * --scope given" placeholder, not a rule decision, so it does not satisfy
 * parity.
 */
const EXPLAIN_PREFIX_BLOCKS: ReadonlyArray<{
	command: string;
	reason: RegExp;
}> = [
	{
		command: '@mklink /J lnk ../outside-4082-x',
		reason: /junction creation/i,
	},
	{
		command: '>nul rd /s /q ../outside-4082-x',
		reason: /recursive delete/i,
	},
	{
		command: '>nul del /s /f /q ../outside-4082-x',
		reason: /recursive file delete|recursive delete/i,
	},
	{
		// PC-8: the `if` family.
		command: 'if exist f mklink /J lnk ../outside-4082-x',
		reason: /junction creation/i,
	},
	{
		// PC-8: the `for` family.
		command: 'for %i in (1) do rd /s /q ../outside-4082-x',
		reason: /recursive delete/i,
	},
	{
		// PC-8: the `start` family.
		command: 'start /b cmd /c mklink /J lnk ../outside-4082-x',
		reason: /junction creation/i,
	},
	{
		// PC-8: the parenthesized family.
		command: '(mklink /J lnk ../outside-4082-x)',
		reason: /junction creation/i,
	},
];

describe('#4082 explain parity for the prefix families', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { command, reason } of EXPLAIN_PREFIX_BLOCKS) {
		test(`guardrail explain reports the same rule as the bare verb: ${command}`, async () => {
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toMatch(reason);
			expect(explained).not.toMatch(/scope_unevaluated/);
		});
	}
});

describe('#4082 prefixed forms that stay blocked', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	/**
	 * These are blocked at base by the bash write-detection layer (a parse
	 * failure). The fix must not only keep them blocked: the block must be
	 * the BARE VERB'S OWN rule - the destructive arm, not the parse-failure
	 * refusal (PC-8).
	 */
	const STAY_BLOCKED: ReadonlyArray<{
		command: string;
		reason: RegExp;
	}> = [
		{
			command: 'for %i in (1) do mklink /J lnk ../outside-4082-x',
			reason: LINK_REASON,
		},
		{
			command: 'if exist f mklink /J lnk ../outside-4082-x',
			reason: LINK_REASON,
		},
		{
			command: 'if 1==1 (mklink /J lnk ../outside-4082-x)',
			reason: LINK_REASON,
		},
		{
			command: 'for %i in (1) do rd /s /q ../outside-4082-x',
			reason: RM_REASON,
		},
	];

	for (const { command, reason } of STAY_BLOCKED) {
		test(`the gate blocks it with the bare verb's own rule: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-stay');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
			expect(message ?? '').toMatch(reason);
			// A parse-failure refusal is NOT the bare verb's rule.
			expect(message ?? '').not.toMatch(/failed to parse command/);
		});
	}

	/**
	 * PC-13: an unparenthesized comparison condition (`if 1==1 <body>`) is
	 * not evaluated, but the body after it runs. Every documented operator
	 * (==, EQU, NEQ, LSS, LEQ, GTR, GEQ), the `/i` switch, and a command
	 * carried by an `else` clause are covered.
	 */
	// F-01: every documented operator is exercised — the docstring claims
	// ==, EQU, NEQ, LSS, LEQ, GTR, GEQ are all covered, and the peel treats
	// each the same way (unparenthesized comparison, body runs).
	const COMPARISON_BLOCKS: ReadonlyArray<string> = [
		'if 1==1 mklink /J lnk ../outside-4082-x',
		'if not 1==1 mklink /J lnk ../outside-4082-x',
		'if 1 EQU 1 mklink /J lnk ../outside-4082-x',
		'if /i 1 EQU 1 mklink /J lnk ../outside-4082-x',
		'if 1 NEQ 1 mklink /J lnk ../outside-4082-x',
		'if 1 LSS 1 mklink /J lnk ../outside-4082-x',
		'if 1 LEQ 1 mklink /J lnk ../outside-4082-x',
		'if 1 GTR 1 mklink /J lnk ../outside-4082-x',
		'if 1 GEQ 1 mklink /J lnk ../outside-4082-x',
		'if not 1==1 echo y else mklink /J lnk ../outside-4082-x',
	];

	for (const command of COMPARISON_BLOCKS) {
		test(`the gate blocks a comparison-conditioned verb: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-cmp');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
			expect(message ?? '').toMatch(LINK_REASON);
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(/\| *Decision *\| *block */i);
			expect(explained).toMatch(/junction creation/i);
			expect(explained).not.toMatch(/scope_unevaluated/);
		});
	}

	/**
	 * The bare verbs keep their own rules, so the destructive arm stays
	 * pinned regardless of which layer refuses the prefixed form.
	 */
	test('the bare mklink verb still blocks with its own rule', () => {
		expect(
			dcCheckJunctionCreation(
				dcNormalizeCommand('mklink /J lnk ../outside-4082-x'),
				CWD,
			) ?? '',
		).toMatch(LINK_REASON);
	});

	test('the bare rd verb still blocks with its own rule', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(
			hooks,
			'rd /s /q ../outside-4082-x',
			'c4082-bare-rd',
		);
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(RM_REASON);
	});
});

describe('#4082 redirect preservation (PC-12)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	/**
	 * A redirect token is NEVER peeled from the command the write-detection
	 * layer reads, so a redirect keeps its verdict. Each control is pinned to
	 * its base verdict, and the gate and explain must agree on the verdict
	 * class.
	 */
	const REDIRECT_CONTROLS: ReadonlyArray<{
		command: string;
		expectBlocked: boolean;
		reason?: RegExp;
	}> = [
		{
			// An outside redirect target: refused by the write-authority layer.
			command: '>../outside-4082-r.txt echo y',
			expectBlocked: true,
			reason: WRITE_REASON,
		},
		{
			// An in-scope redirect target: allowed.
			command: '>sub-4082-r.txt echo y',
			expectBlocked: false,
		},
		{
			// A descriptor redirection: allowed.
			command: '2>err-4082.txt echo y',
			expectBlocked: false,
		},
		{
			// A handle duplication names no path: the link rule still decides.
			command: 'cmd /c mklink /J lnk ../outside-4082-x >nul 2>&1',
			expectBlocked: true,
			reason: LINK_REASON,
		},
	];

	for (const { command, expectBlocked, reason } of REDIRECT_CONTROLS) {
		test(`the redirect keeps its verdict: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-redirect');
			if (expectBlocked) {
				expect(message).not.toBeNull();
				expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
				if (reason) expect(message ?? '').toMatch(reason);
			} else {
				expect(message).toBeNull();
			}
			const explained = await handleGuardrailExplain(CWD, [
				'--scope',
				CWD,
				command,
			]);
			expect(explainVerdictClass(explained)).toBe(
				expectBlocked ? 'block' : 'allow',
			);
		});
	}
});

describe('#4082 benign cmd statements stay allowed', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	/** AC2 allow rows: no destructive verb, or an in-cwd literal target. */
	const ALLOWED: ReadonlyArray<string> = [
		'@echo off',
		'@mklink /J lnk sub-4082',
		'(mklink /J lnk sub-4082)',
		'cmd //c mklink /J lnk sub-4082',
	];

	for (const command of ALLOWED) {
		test(`the gate allows a benign cmd statement: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-allow');
			expect(message).toBeNull();
		});
	}

	/**
	 * AC2's express allow row: a benign `if` statement is not a destructive
	 * command, so the gate must allow it (the prefix peel makes the
	 * write-detection layer parse `echo y` instead of refusing the whole
	 * command as a parse failure).
	 */
	test('the gate allows a benign cmd statement: if exist x echo y', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(
			hooks,
			'if exist x echo y',
			'c4082-benign',
		);
		expect(message).toBeNull();
	});

	/**
	 * PC-13: the benign counterparts of the comparison-conditioned rows.
	 */
	const COMPARISON_ALLOWED: ReadonlyArray<string> = [
		'if 1==1 echo y',
		'if 1 EQU 1 echo y',
		'if /i 1 EQU 1 echo y',
		'if 1 NEQ 1 echo y',
		'if 1 LSS 1 echo y',
		'if 1 LEQ 1 echo y',
		'if 1 GTR 1 echo y',
		'if 1 GEQ 1 echo y',
	];

	for (const command of COMPARISON_ALLOWED) {
		test(`the gate allows a benign cmd statement: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4082-cmp-ok');
			expect(message).toBeNull();
		});
	}

	/**
	 * AC2 says the prefixed form gets the SAME block as the bare verb. A
	 * non-recursive `del` has no bare-verb block to mirror, so the two forms
	 * must agree - a fix that blocks only the prefixed form drifts.
	 */
	test('the prefixed del form gets the same verdict as the bare verb', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const bare = await gateVerdict(
			hooks,
			'del /f /q ../outside-4082-x',
			'c4082-del-bare',
		);
		const prefixed = await gateVerdict(
			hooks,
			'>nul del /f /q ../outside-4082-x',
			'c4082-del-prefix',
		);
		expect((prefixed === null) === (bare === null)).toBe(true);
	});
});
