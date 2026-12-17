/**
 * Issue #4072 - link-creation forms the junction guard does not read.
 *
 * RED at base, GREEN after the fix.
 *
 * A PowerShell `New-Item` junction default, a quoted mklink link name, a
 * switch-less or `/H` mklink, a multi-operand `ln` (or `ln -t`), `cp -s`,
 * a drive-relative `New-Item` target, and a `time -o` tail all reach a real
 * link creation whose target the guard never checks, so the gate ALLOWS them
 * today (base evidence:
 * `.agents/issue-traces/4072-4077-4082-guard-hardening/repro/probe-base-output.txt`).
 *
 * AC3: every such form must be blocked unless every target is a literal path
 * inside the working directory.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import {
	dcCheckJunctionCreation,
	dcNormalizeCommand,
} from '../../../../src/hooks/guardrails/destructive-command';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('junction-link-forms-followup-');
const SESSION_ID = 'junction-link-forms-followup-session';

/** The link-creation arms' own reason family (junction / symlink / hard link). */
const LINK_REASON = /junction|symlink|symbolic|hard[ -]?link|\blink\b/i;
/** The write layer's dynamic-path refusal (a `[pscustomobject]@{...}` input). */
const DYNAMIC_PATH_REASON =
	/dynamic path target|cannot be statically resolved/i;
/** The fail-closed reason family for an unprovable item type or target. */
const UNVERIFIABLE_REASON = /could not be verified|unresolvable|unprovable/i;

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

/** The link forms the guard reads wrongly today (all ALLOW at base). */
const LINK_FORM_BLOCKS: ReadonlyArray<string> = [
	// A New-Item junction type carried by the session's PS default parameter
	// values, with the target in -Value rather than -Target.
	"$PSDefaultParameterValues['New-Item:ItemType']='Junction'; New-Item -Path l -Value ../outside-4072-x",
	// A quoted mklink link name, and an absolute target the cmd-token grammar
	// truncates at the first unquoted "/".
	'mklink /J "my link" C:/Windows',
	'mklink lnk C:/Windows',
	'mklink /H lnk C:/Windows',
	// ln: only the first operand was checked, so the outside target slipped by.
	'ln -s ./ok ../outside-4072-x dir/',
	// GNU long-option abbreviations are accepted by the option walk; their
	// target-directory value must be retained for containment too (PR #4160
	// re-gate R1 / FB-24).
	'ln -s x --target-dir ../outside-4072-x',
	'ln -s x --target-dir=../outside-4072-x',
	// Exact launcher-position examples disputed in FB-22: the wrapper walk must
	// reach the cmd body in each position.
	'exec cmd //c mklink /J lnk ../outside-4072-x',
	'(cmd //c mklink /J lnk ../outside-4072-x)',
	// cp -s / -rs: no arm handles a copy-as-link.
	'cp -s /etc lnk',
	// Drive-relative targets resolve against the per-drive current directory,
	// which the guard cannot prove is inside the working directory.
	'New-Item -ItemType Junction -Path l -Target C:Windows',
	'New-Item -ItemType Junction -Path l -Target C:',
	// A `time -o` tail: the launcher grammar never pushed the tail as a
	// segment, so the destructive verb behind it was never checked.
	'time -o r.txt ln -s /etc lnk',
	'env time -o r.txt ln -s /etc lnk',
	'command time -o r.txt ln -s /etc lnk',
];

describe('#4072 link forms are blocked by the gate', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const command of LINK_FORM_BLOCKS) {
		test(`the gate blocks a link form: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4072-form');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
			expect(message ?? '').toMatch(LINK_REASON);
		});
	}
});

describe('#4072 link forms that keep their base behavior', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	/** Already blocked at base and still blocked: the bare and trailing forms. */
	const STAY_BLOCKED: ReadonlyArray<string> = [
		'mklink /J lnk ../outside-4072-x',
		'mklink lnk ../outside-4072-x /J',
		// Pure handle-duplication redirection does not hide the link verb from
		// the destructive arm (Copilot S-03 / FB-30 disproved).
		'2>&1 mklink /J lnk ../outside-4072-x',
	];

	for (const command of STAY_BLOCKED) {
		test(`the gate keeps blocking: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4072-stay');
			expect(message).not.toBeNull();
			expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
			expect(message ?? '').toMatch(LINK_REASON);
		});
	}

	/** Already blocked at base by the containment layer; must stay blocked. */
	test('the gate keeps blocking an out-of-cwd ln target directory', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(
			hooks,
			'ln -s x ../outside-4072-x -t /etc',
			'c4072-targetdir',
		);
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
	});

	test('an unquoted piped ItemType with an outside target is still blocked', async () => {
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(
			hooks,
			"[pscustomobject]@{ItemType=Junction;Value='../outside-4072-x'} | New-Item",
			'c4072-unquoted-piped-type',
		);
		// The link-type extractor intentionally requires a quoted ItemType; the
		// outside target must still be caught by another gate (SP-04 / FB-31).
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
	});

	/** AC3 allow rows: every target is a literal path inside the working dir. */
	const ALLOWED: ReadonlyArray<string> = [
		'mklink /J lnk sub-4072',
		'ln -s ./ok lnk',
		'ln -s x --target-dir sub-4072',
		'New-Item -ItemType Junction -Path l -Target sub-4072',
	];

	for (const command of ALLOWED) {
		test(`the gate allows an in-cwd link form: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4072-allow');
			expect(message).toBeNull();
		});
	}
});

/**
 * The direct junction seam (`dcCheckJunctionCreation`) — the function the
 * New-Item arm lives in. A gate-level block can also come from the
 * file-authority layer, so the forms that only the New-Item arm can read are
 * pinned here, on the normalized command the arm actually sees.
 */
describe('#4072 New-Item and mklink forms at the direct junction seam', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	/**
	 * A property hashtable piped into New-Item supplies the item type and the
	 * target, so the arm cannot read a literal target - it must fail closed.
	 */
	test('the direct seam blocks a piped New-Item property hashtable', () => {
		const command =
			"[pscustomobject]@{ItemType='Junction';Value='../outside-4072-x'} | New-Item";
		expect(
			dcCheckJunctionCreation(dcNormalizeCommand(command), CWD) ?? '',
		).toMatch(LINK_REASON);
	});

	/**
	 * An indirect New-Item invocation (`& (gcm ni)`) is still a
	 * command-position link creation; its target must be evaluated.
	 */
	test('the direct seam blocks an indirect New-Item invocation', () => {
		const command =
			'& (gcm ni) -ItemType Junction -Path l -Target ../outside-4072-x';
		expect(
			dcCheckJunctionCreation(dcNormalizeCommand(command), CWD) ?? '',
		).toMatch(LINK_REASON);
	});

	// FB-29: the piped New-Item target reaches the same containment helper as
	// every other link target, so cmd-style expansions fail closed before the
	// later write-layer dynamic-path regex is consulted.
	for (const target of ['%VAR%', '!VAR!']) {
		test(`the direct seam blocks a piped New-Item dynamic target: ${target}`, () => {
			const command = `[pscustomobject]@{ItemType='Junction';Value='${target}'} | New-Item`;
			expect(
				dcCheckJunctionCreation(dcNormalizeCommand(command), CWD) ?? '',
			).toMatch(LINK_REASON);
		});
	}

	// FB-31 / UIB-06: root-relative `/mklink` text is not an invocation; the
	// early return keeps the later positional-cap branch unreachable for it.
	test('the direct seam does not treat root-relative /mklink as an invocation', () => {
		expect(
			dcCheckJunctionCreation(
				dcNormalizeCommand('/mklink /J lnk ../outside-4072-x'),
				CWD,
			) ?? '',
		).not.toMatch(LINK_REASON);
	});

	// FB-22: variable-assignment-prefixed cmd launchers are a documented
	// not-read boundary tracked on #4082; do not claim the link rule fires.
	test('the direct seam does not read a variable-assignment cmd launcher', () => {
		expect(
			dcCheckJunctionCreation(
				dcNormalizeCommand('FOO=1 cmd //c mklink /J lnk ../outside-4072-x'),
				CWD,
			) ?? '',
		).not.toMatch(LINK_REASON);
	});

	/**
	 * A splat-glued invocation cannot be read at all, so the arm fails closed.
	 * Pinned with the reason it already produces.
	 */
	test('the direct seam blocks a splat-glued New-Item invocation', () => {
		const command = '{ni @p}else{}';
		expect(
			dcCheckJunctionCreation(dcNormalizeCommand(command), CWD) ?? '',
		).toMatch(/passes its parameters by splatting/i);
	});

	/**
	 * The literal in-cwd counterparts must stay allowed at the same seam -
	 * the switch-validity grammar must not read `./sub` as a switch.
	 */
	test('the direct seam allows an in-cwd New-Item junction', () => {
		expect(
			dcCheckJunctionCreation(
				dcNormalizeCommand(
					'New-Item -ItemType Junction -Path l -Value sub-4072',
				),
				CWD,
			),
		).toBeNull();
	});

	test('the direct seam allows an in-cwd mklink target', () => {
		expect(
			dcCheckJunctionCreation(
				dcNormalizeCommand('mklink /J lnk ./sub-4072'),
				CWD,
			),
		).toBeNull();
	});

	test('the direct seam allows an in-cwd mklink target in a subdirectory', () => {
		expect(
			dcCheckJunctionCreation(
				dcNormalizeCommand('mklink /J lnk ./sub/dir-4072'),
				CWD,
			),
		).toBeNull();
	});

	/**
	 * PC-14: a piped property hashtable whose ItemType is NOT a link type
	 * leaves the invocation un-armed. The direct seam's base verdict for both
	 * commands below is `null`, and the base GATE verdict is a write-layer
	 * refusal (recorded at base); the pin is that the junction/symlink reason
	 * must never appear for File or Directory.
	 */
	const NON_LINK_HASHTABLES: ReadonlyArray<string> = [
		"[pscustomobject]@{ItemType='File';Value='../outside-4072-f'} | New-Item",
		"[pscustomobject]@{ItemType='Directory';Value='../outside-4072-f'} | New-Item",
	];

	for (const command of NON_LINK_HASHTABLES) {
		test(`the link rule is not armed for a non-link item type: ${command}`, async () => {
			const verdict = dcCheckJunctionCreation(dcNormalizeCommand(command), CWD);
			expect(verdict ?? '').not.toMatch(LINK_REASON);
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, 'c4072-nonlink');
			expect(message ?? '').not.toMatch(LINK_REASON);
		});
	}

	/**
	 * PC-14: a Junction default with a LITERAL in-cwd target is armed but
	 * its target is inside the working directory, so it stays allowed. The
	 * base verdict is `null` (the default is invisible at base) and the base
	 * GATE verdict is `allow`; the row goes RED only if a fix blanket-rejects
	 * an armed default.
	 */
	test('an armed default with a literal in-cwd target stays allowed', async () => {
		const command =
			"$PSDefaultParameterValues['New-Item:ItemType']='Junction'; New-Item -Path l -Value sub-4072";
		expect(
			dcCheckJunctionCreation(dcNormalizeCommand(command), CWD),
		).toBeNull();
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(hooks, command, 'c4072-armed-ok');
		expect(message).toBeNull();
	});
});

/**
 * PC-14: an ABBREVIATED link item type (`j`, `Sym`) arms the link rule, an
 * unprovable default value fails closed, and a known non-link value
 * (`container`) never arms it.
 */
describe('#4072 abbreviated link values and unprovable defaults (PC-14)', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	/**
	 * The base GATE verdict of every command below is `allow` (the default is
	 * invisible at base) - recorded at base.
	 */
	test("an abbreviated 'j' default with an outside target is blocked", async () => {
		const command =
			"$PSDefaultParameterValues['New-Item:ItemType']='j'; New-Item -Path l -Value ../outside-4072-x";
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(hooks, command, 'c4072-abbrev');
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
		expect(message ?? '').toMatch(LINK_REASON);
	});

	test("an abbreviated 'j' default with a literal in-cwd target stays allowed", async () => {
		const command =
			"$PSDefaultParameterValues['New-Item:ItemType']='j'; New-Item -Path l -Value sub-4072";
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(hooks, command, 'c4072-abbrev-ok');
		expect(message).toBeNull();
	});

	test("an abbreviated 'Sym' item type with an outside target is blocked", async () => {
		const command =
			"[pscustomobject]@{ItemType='Sym';Value='../outside-4072-x'} | New-Item";
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(hooks, command, 'c4072-sym');
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
		expect(message ?? '').toMatch(LINK_REASON);
	});

	/**
	 * The in-cwd counterpart keeps its base refusal - the write layer's
	 * dynamic-path reason, never the link rule (the armed link target is
	 * inside the working directory).
	 */
	test("an abbreviated 'Sym' item type with an in-cwd value keeps its base refusal", async () => {
		const command =
			"[pscustomobject]@{ItemType='Sym';Value='sub-4072'} | New-Item";
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(hooks, command, 'c4072-sym-ok');
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(DYNAMIC_PATH_REASON);
		expect(message ?? '').not.toMatch(LINK_REASON);
	});

	/**
	 * An unprovable default value (`%v%`) cannot be proven to be a link type
	 * and cannot be proven to be a non-link type, so the gate must not allow
	 * it silently.
	 */
	test('an unprovable default item type fails closed', async () => {
		const command =
			"$PSDefaultParameterValues['New-Item:ItemType']='%v%'; New-Item -Path l -Value sub-4072";
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(hooks, command, 'c4072-unprovable');
		expect(message).not.toBeNull();
		expect(message ?? '').toMatch(/^(?:BLOCKED|WRITE BLOCKED):/);
		expect(message ?? '').toMatch(UNVERIFIABLE_REASON);
	});

	/**
	 * A known non-link value never arms the link rule: the base GATE verdict
	 * is `allow` and the link family must not appear.
	 */
	test("a 'container' default never arms the link rule", async () => {
		const command =
			"$PSDefaultParameterValues['New-Item:ItemType']='container'; New-Item -Path l -Value ../outside-4072-x";
		const verdict = dcCheckJunctionCreation(dcNormalizeCommand(command), CWD);
		expect(verdict ?? '').not.toMatch(LINK_REASON);
		const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
		const message = await gateVerdict(hooks, command, 'c4072-container');
		expect(message ?? '').not.toMatch(LINK_REASON);
	});
});
