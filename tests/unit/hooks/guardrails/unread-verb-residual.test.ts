/**
 * Issues #4072 / #4077 / #4082 — residual unread-verb spellings.
 *
 * RED at base (origin/main 2e43abc46), GREEN after the fix.
 *
 * The gate's verb-anchored arms read whole segments and known wrappers, so
 * nine spellings that execute a destructive verb or create a link are ALLOWED
 * today (base probe recorded in
 * `.agents/issue-traces/4072-4077-4082-residual-unread-verbs/01-issue-summary.md`):
 * a verb composed inside a command substitution, a quoted cmd `if` payload,
 * brace/parameter-expansion verb spellings, trap and source
 * process-substitution payloads, `tcsh`/`csh`/`script` launcher payloads, and
 * a kept-quote mklink link name with a space.
 *
 * AC1-AC6: each spelling must be BLOCKED by `toolBefore` with a `/BLOCKED/i`
 * (or destructive-reason) message, and `/swarm guardrail explain` must return
 * decision `block` for the same command. Benign equivalents must stay allowed
 * on both surfaces (over-block guard).
 *
 * Each test carries exactly one `expect` so the frozen base-leg oracle can
 * anchor on that assertion's own diagnostic.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { handleGuardrailExplain } from '../../../../src/services/guardrail-explain-service';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const CWD = canonicalMkdtemp('unread-verb-residual-');
const SESSION_ID = 'unread-verb-residual-session';

/**
 * The gate-refusal family the fix must produce: a `BLOCKED`/`WRITE BLOCKED`
 * prefix or a destructive reason of its own (recursive delete / link creation).
 * At base every block command below is allowed, so the gate message is null
 * and this match fails with the command's own tagged diagnostic.
 */
const GATE_BLOCK =
	/BLOCKED|recursive delete|junction|symlink|symbolic|hard[ -]?link/i;

/** Explain parity: the dry-run table's Decision cell must say `block`. */
const EXPLAIN_BLOCK = /\| *Decision *\| *block */i;
/** Over-block guard: the same table must say `allow` for benign commands. */
const EXPLAIN_ALLOW = /\| *Decision *\| *allow */i;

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
 * this file — never an installed package.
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
 * AC1-AC6 block rows: every spelling that executes a destructive verb or
 * creates a link outside the working directory.
 */
const BLOCK_SPELLINGS: ReadonlyArray<{
	id: string;
	command: string;
}> = [
	{ id: 'subst-verb', command: '$(printf rm) -rf ../outside' },
	{
		id: 'quoted-if-payload',
		command: 'cmd /c if exist x "rd /s /q ../outside-4072-x"',
	},
	{ id: 'brace-verb', command: 'cmd //c m{k,}link /J lnk ../x' },
	{ id: 'param-verb', command: 'cmd //c mk${x}link /J lnk ../x' },
	{ id: 'trap-payload', command: "trap 'cmd //c mklink /J lnk ../x' EXIT" },
	{
		id: 'source-procsub',
		command: 'source <(echo "cmd //c mklink /J lnk ../x")',
	},
	{ id: 'tcsh-payload', command: 'tcsh -c "rm -rf ../x"' },
	{ id: 'csh-payload', command: 'csh -c "rm -rf ../x"' },
	{ id: 'script-payload', command: 'script -qc "rm -rf ../x" /dev/null' },
	{ id: 'kept-quote-mklink', command: 'cmd //c \'mklink /J "my link" sub\'' },
	{
		id: 'script-append-command',
		command: 'script --append --command "rm -rf ../x" /dev/null',
	},
	{ id: 'if-quoted-condition', command: 'cmd /c if exist "x" "rd /s /q ../x"' },
	{ id: 'if-eq-quoted', command: 'cmd /c if "a"=="b" "rd /s /q ../x"' },
	{
		id: 'source-unquoted-echo',
		command: 'source <(echo cmd //c mklink /J lnk ../x)',
	},
	{
		id: 'script-I-glued',
		command: 'script -Iinput -c "rm -rf ../x" /dev/null',
	},
	{
		id: 'script-Ic-glued',
		command: 'script -Ic log -c "rm -rf ../x" /dev/null',
	},
	{ id: 'script-glued-c', command: 'script -qc"rm -rf ../x" /dev/null' },
	{
		id: 'script-comm-abbrev',
		command: 'script --comm "rm -rf ../x" /dev/null',
	},
	{ id: 'substitution-concat', command: "$(printf 'r''m') -rf ../x" },
	{ id: 'double-expansion', command: 'cmd //c mk${x}${y}link /J lnk ../x' },
	{
		id: 'trap-if-body',
		command: "trap 'cmd //c if exist x rd /s /q ../x' EXIT",
	},
	{ id: 'bare-kept-quote', command: 'cmd //c mklink /J "my link" sub' },
	{ id: 'if-d-c-switch', command: 'cmd /d /c if exist x "rd /s /q ../x"' },
	{
		id: 'nested-bash-if',
		command: `bash -c 'cmd /c if exist x "rd /s /q ../x"'`,
	},
	{
		id: 'nested-bash-substitution',
		command: `bash -c '$(printf rm) -rf ../x'`,
	},
	{
		id: 'nested-bash-trap',
		command: `bash -c "trap 'cmd //c mklink /J lnk ../x' EXIT"`,
	},
	{
		id: 'nested-bash-source',
		command: `bash -c 'source <(echo "cmd //c mklink /J lnk ../x")'`,
	},
	{
		id: 'nested-bash-brace',
		command: `bash -c 'cmd //c m{k,}link /J lnk ../x'`,
	},
	{ id: 'trap-separator', command: "trap 'echo hi; rd /s /q ../x' EXIT" },
	{
		id: 'source-printf-fmt',
		command: "source <(printf %s 'cmd //c mklink /J lnk ../x')",
	},
	{
		id: 'second-segment-wrapper',
		command: `echo hi; bash -c 'cmd /c if exist x "rd /s /q ../x"'`,
	},
	{ id: 'leading-expansion', command: 'cmd //c ${x}mklink /J lnk ../x' },
	{
		id: 'source-echo-n',
		command: 'source <(echo -n "cmd //c mklink /J lnk ../x")',
	},
	{
		id: 'if-nested-launcher',
		command: 'cmd /c if exist x "cmd //c rd /s /q ../x"',
	},
	{
		id: 'script-timing-c',
		command: 'script --timing -c "rm -rf ../x" /dev/null',
	},
	// PR #4305 review round: confirmed bypasses of the first fix.
	{ id: 'subst-rd', command: '$(printf rd) /s /q ../x' },
	{ id: 'subst-cp', command: '$(printf cp) -r ../src ../dest' },
	{ id: 'subst-mklink', command: '$(printf mklink) /J lnk ../x' },
	// In-workspace target: only the unread switch set (/J) can block this.
	{ id: 'subst-mklink-in-workspace', command: '$(printf mklink) /J lnk sub' },
	{ id: 'subst-ln', command: '$(printf ln) -s target link' },
	{ id: 'param-mid-verb', command: 'cmd //c m${x}link /J lnk ../x' },
	{ id: 'param-leading-verb', command: 'cmd //c ${x}link /J lnk ../x' },
	{ id: 'param-trailing-verb', command: 'cmd //c mkl${x} /J lnk ../x' },
	{ id: 'brace-empty-first', command: 'cmd //c m{,k}link /J lnk ../x' },
	{ id: 'trap-quote-concat', command: "trap 'r''m -rf ../x' EXIT" },
	{ id: 'trap-newline', command: "trap 'echo hi\nrm -rf ../x' EXIT" },
	{
		id: 'source-printf-quoted-format',
		command: "source <(printf '%s' 'cmd //c mklink /J lnk ../x')",
	},
	{
		id: 'source-echo-quote-concat',
		command: "source <(echo 'r''m -rf ../x')",
	},
	{
		id: 'source-separator',
		command: "source <(echo 'hi'; rm -rf ../x)",
	},
	{
		id: 'path-qualified-cmd-brace',
		command: 'C:\\Windows\\System32\\cmd.exe //c m{k,}link /J lnk ../x',
	},
	{
		id: 'path-qualified-cmd-if',
		command: 'C:\\Windows\\System32\\cmd.exe /c if exist x "rd /s /q ../x"',
	},
	{ id: 'tcsh-cluster', command: 'tcsh -xc "rm -rf ../x"' },
	{ id: 'csh-cluster', command: 'csh -ec "rm -rf ../x"' },
	{
		id: 'script-command-equals',
		command: 'script --command="rm -rf ../x" /dev/null',
	},
	{
		id: 'script-input-output',
		command: 'script --input in --output out -c "rm -rf ../x" /dev/null',
	},
	{ id: 'script-T', command: 'script -T timing -c "rm -rf ../x" /dev/null' },
	{ id: 'script-O', command: 'script -O log -c "rm -rf ../x" /dev/null' },
	{
		id: 'dot-form-source',
		command: '. <(echo "cmd //c mklink /J lnk ../x")',
	},
	{
		id: 'source-non-echo-recursion',
		command: "source <(bash -c 'rm -rf ../x')",
	},
	{
		id: 'comspec-brace',
		command: '${COMSPEC} //c m{k,}link /J lnk ../x',
	},
	{
		id: 'cmd-exe-quoted-if',
		command: 'cmd.exe /c if exist x "rd /s /q ../x"',
	},
	{
		id: 'source-printf-format-payload',
		command: "source <(printf 'rm -rf %s' '../x')",
	},
	{
		id: 'quoted-cmd-head-brace',
		command: '"cmd.exe" //c m{k,}link /J lnk ../x',
	},
	{
		id: 'nested-source-depth',
		command: `source <(source <(source <(source <(source <(source <(source <(source <(source <(echo "cmd //c mklink /J lnk ../x"))))))))`,
	},
];

describe('#4072/#4077/#4082 residual unread verbs are blocked by the gate', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { id, command } of BLOCK_SPELLINGS) {
		test(`the gate blocks an unread-verb spelling: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, `urv-gate-${id}`);
			expect(message ?? '').toMatch(GATE_BLOCK);
		});
	}
});

/**
 * PR #4305 feedback round: the feedback-round block rows must block with
 * the unread-verb reason itself, not any destructive-family arm — this is
 * what makes the rows discriminate the new rules (TI-01/TF-005).
 */
describe('#4305 feedback-round block rows carry the unread-verb reason', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	// Launcher rows (tcsh/csh/script) block through unwrap + downstream
	// arms, not the unread scan, so only unread-rule rows are asserted here.
	const UNREAD_RULE_IDS = new Set([
		'subst-rd',
		'subst-cp',
		'subst-mklink',
		'subst-ln',
		'param-mid-verb',
		'param-leading-verb',
		'param-trailing-verb',
		'brace-empty-first',
		'trap-quote-concat',
		'trap-newline',
		'source-printf-quoted-format',
		'source-echo-quote-concat',
		'source-separator',
		'path-qualified-cmd-brace',
		'path-qualified-cmd-if',
		'dot-form-source',
		'source-non-echo-recursion',
		'comspec-brace',
		'cmd-exe-quoted-if',
		'source-printf-format-payload',
		'quoted-cmd-head-brace',
		'nested-source-depth',
	]);
	for (const { id, command } of BLOCK_SPELLINGS.filter((s) =>
		UNREAD_RULE_IDS.has(s.id),
	)) {
		test(`gate blocks with unread-verb reason: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, `urv-reason-${id}`);
			expect(message ?? '').toMatch(/unread verb spelling/i);
		});
	}
});

/**
 * Explain parity: `/swarm guardrail explain` must reach the same verdict as
 * the gate for every block row above.
 */
describe('#4072/#4077/#4082 explain parity for residual unread verbs', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { id, command } of BLOCK_SPELLINGS) {
		test(`guardrail explain reports block: ${command}`, async () => {
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(EXPLAIN_BLOCK);
		});
	}
});

/**
 * AC1-AC6 allow rows: benign equivalents must stay allowed on both surfaces,
 * so the fix cannot reach green by refusing everything.
 */
const ALLOW_SPELLINGS: ReadonlyArray<{
	id: string;
	command: string;
}> = [
	{ id: 'printf-hello', command: '$(printf hello)' },
	{ id: 'pwd', command: '$(pwd)' },
	{ id: 'echo', command: 'echo hello' },
	{ id: 'if-echo', command: 'cmd /c if exist x echo y' },
	{ id: 'mklink-incwd', command: 'cmd //c mklink /J my-link sub' },
	{ id: 'tcsh-echo', command: 'tcsh -c "echo hello"' },
	{ id: 'csh-echo', command: 'csh -c "echo hello"' },
	{ id: 'script-echo', command: 'script -qc "echo hello" /dev/null' },
	{ id: 'trap-echo', command: "trap 'echo hi' EXIT" },
	{ id: 'trap-prints-verb', command: "trap 'echo mklink' EXIT" },
	{ id: 'source-printf-echo', command: "source <(printf 'echo mklink\\n')" },
	{ id: 'echo-brace-text', command: "echo 'm{k,}link /J lnk ../x'" },
	{ id: 'if-echo-quoted', command: 'cmd /c if exist x "echo del"' },
	{
		id: 'source-echo-cmd-echo',
		command: 'source <(echo "cmd //c echo mklink")',
	},
	{ id: 'shell-echo-if-shape', command: 'echo c if exist x "rm -rf"' },
	{
		id: 'script-append-echo',
		command: 'script --append --command "echo hi" /dev/null',
	},
];

describe('#4072/#4077/#4082 benign equivalents stay allowed', () => {
	beforeEach(() => {
		resetSwarmState();
		startAgentSession(SESSION_ID, 'architect', CWD);
	});

	for (const { id, command } of ALLOW_SPELLINGS) {
		test(`the gate allows a benign spelling: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, `urv-allow-${id}`);
			expect(message).toBeNull();
		});
	}

	// PR #4305 feedback round: benign spellings for the newly covered
	// forms must stay allowed (cluster flags, option forms, COMSPEC heads).
	for (const { id, command } of [
		{ id: 'tcsh-cluster-echo', command: 'tcsh -xc "echo hello"' },
		{
			id: 'script-command-equals-echo',
			command: 'script --command="echo hi" /dev/null',
		},
		{
			id: 'script-input-echo',
			command: 'script --input in -c "echo hello" /dev/null',
		},
		{ id: 'comspec-echo', command: '${COMSPEC} //c echo hello' },
		{ id: 'cmd-exe-echo', command: 'cmd.exe /c echo hello' },
		{ id: 'dot-form-echo', command: '. <(echo "echo hello")' },
		{
			id: 'source-printf-percent',
			command: "source <(printf '%s' 'echo hello')",
		},
	]) {
		test(`the gate allows a benign feedback-round spelling: ${command}`, async () => {
			const hooks = createGuardrailsHooks(CWD, undefined, defaultConfig());
			const message = await gateVerdict(hooks, command, `urv-allow-${id}`);
			expect(message).toBeNull();
		});
	}

	// `cmd /c if exist x echo y` is excluded here: explain already reports
	// `block` for it at base via a parse_error fail-closed path (not a
	// destructive rule), while the gate allows it. The gate-allow assertion
	// above is the over-block control for that spelling.
	for (const { id, command } of ALLOW_SPELLINGS.filter(
		(s) => s.id !== 'if-echo' && s.id !== 'if-echo-quoted',
	)) {
		test(`guardrail explain allows a benign spelling: ${command}`, async () => {
			const explained = await handleGuardrailExplain(CWD, [command]);
			expect(explained).toMatch(EXPLAIN_ALLOW);
		});
	}
});
