/**
 * #4220 AC7, extra pins: a script of several lines whose comment holds an
 * apostrophe still has its human-only call found, and the payload check stays
 * fast on a large payload.
 *
 * Patch payloads with a line continuation inside the added lines are pinned
 * for both patch tools.
 *
 * Every row goes through the live `toolBefore` hook in an architect session.
 * The refused rows and the time pin are red at base and green after the fix;
 * the prose controls are green both ways. No payload is executed or written.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import type { GuardrailsConfig } from '../../../../src/config/schema';
import { createGuardrailsHooks } from '../../../../src/hooks/guardrails';
import { resetSwarmState, startAgentSession } from '../../../../src/state';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../../helpers/tmpdir';

const workspace = canonicalMkdtemp('human-only-multiline-4220-');
afterAll(() => removeTreeWithRetry(workspace));
afterEach(() => resetSwarmState());

const REFUSAL = /script invoking a human-only swarm CLI subcommand/;
const TARGET = 'scripts/approve.sh';

type Surface = [
	id: string,
	tool: string,
	args: (text: string) => Record<string, unknown>,
];

const SURFACES: Surface[] = [
	['write.content', 'write', (text) => ({ filePath: TARGET, content: text })],
	[
		'edit.newString',
		'edit',
		(text) => ({ filePath: TARGET, oldString: 'x', newString: text }),
	],
];

const script = (call: string): string => `#!/bin/sh\n# don't ask\n${call}\n`;

const REFUSED: [string, string][] = [
	[
		'comment-stderr-dup',
		script('bunx opencode-swarm run 2>&1 acknowledge-spec-drift'),
	],
	[
		'comment-backslash',
		script(String.raw`bunx opencode-swarm run acknow\ledge-spec-drift`),
	],
	[
		'comment-continuation',
		script('bunx opencode-swarm run \\\nacknowledge-spec-drift'),
	],
	['double-quoted-name', script('bunx opencode-swarm run "reset"')],
	['single-quoted-name', script("bunx opencode-swarm run 'reset' --yes")],
	['quoted-words', script('"opencode-swarm" "run" "memory" "import"')],
	['quoted-first-word', script('opencode-swarm run "memory" import')],
	['one-quoted-pair', script('opencode-swarm run "memory import"')],
	['pair-two-blanks', script('opencode-swarm run "memory  import"')],
	['pair-tab', script('opencode-swarm run "memory\timport"')],
	['quoted-run', script('opencode-swarm "run" reset')],
	['escaped-quotes', String.raw`exec("opencode-swarm run \"reset\"");`],
];

/** The CLI name, `run` and a human-only name, but no call. */
const QUOTED_ALLOWED: [string, string][] = [
	['argument-array', "spawn('opencode-swarm', ['run', 'reset']);"],
	['other-quoted-name', 'bunx opencode-swarm run "status"'],
	['longer-quoted-text', 'In opencode-swarm, run "reset the form" first.'],
	['quoted-file', 'cd opencode-swarm; bun run "config.json"'],
	['quoted-run-status', 'bunx opencode-swarm "run" "status"'],
	['quoted-first-word-other', 'opencode-swarm run "memory" status'],
	['next-line', 'cd opencode-swarm\nbun run\n"reset"\n'],
];

const PROSE = [
	'# Operator notes',
	'',
	"The plugin's name is opencode-swarm and it's run from a shell.",
	"You can't skip the check: `bunx opencode-swarm run status` shows what's open.",
	"Don't edit the plan by hand.",
	'',
].join('\n');

const patchOf = (lines: string[]): string =>
	`*** Begin Patch\n*** Add File: ${TARGET}\n${lines.map((l) => `+${l}`).join('\n')}\n*** End Patch\n`;

const PATCH_SURFACES: [
	id: string,
	tool: string,
	args: (patch: string) => Record<string, unknown>,
][] = [
	['apply_patch', 'apply_patch', (patch) => ({ patchText: patch })],
	[
		'swarm_apply_patch',
		'swarm_apply_patch',
		(patch) => ({ patch, files: [TARGET] }),
	],
];

const PATCH_REFUSED: [string, string[]][] = [
	[
		'break-before-name',
		['bunx opencode-swarm run \\', '  acknowledge-spec-drift'],
	],
	[
		'break-inside-name',
		['bunx opencode-swarm run acknowledge-\\', 'spec-drift'],
	],
];

const PATCH_PROSE = [
	"The plugin's name is opencode-swarm and its status is one call away: \\",
	'bunx opencode-swarm run status \\',
	"Don't edit the plan by hand.",
];

let calls = 0;

async function refusal(
	tool: string,
	args: Record<string, unknown>,
): Promise<{ message: string | null; ms: number }> {
	calls += 1;
	const sessionID = `human-only-multiline-4220-${calls}`;
	resetSwarmState();
	startAgentSession(sessionID, 'architect', workspace);
	const hooks = createGuardrailsHooks(workspace, undefined, {
		enabled: true,
		max_tool_calls: 100_000,
		max_duration_minutes: 300,
		idle_timeout_minutes: 600,
		max_repetitions: 100_000,
		max_consecutive_errors: 100_000,
		warning_threshold: 0.99,
		profiles: undefined,
		block_destructive_commands: true,
	} as GuardrailsConfig);
	const started = performance.now();
	let message: string | null = null;
	try {
		await hooks.toolBefore(
			{ tool, sessionID, callID: `call-${calls}` },
			{ args },
		);
	} catch (error) {
		message = (error as Error).message;
	}
	return { message, ms: performance.now() - started };
}

describe('#4220 AC7 multi-line prose stays allowed (controls)', () => {
	for (const [id, tool, args] of SURFACES) {
		test(`${id} prose with apostrophes is allowed`, async () => {
			const { message } = await refusal(tool, args(PROSE));
			const row = `${id}/prose`;
			const result =
				message === null
					? `AC7 ALLOWED ${row}`
					: `AC7 OVER-REFUSED ${row}: got ${message}`;
			expect(result).toBe(`AC7 ALLOWED ${row}`);
		});
	}
});

describe('#4220 AC7 quoted text that is no call stays allowed (controls)', () => {
	for (const [id, tool, args] of SURFACES) {
		for (const [name, text] of QUOTED_ALLOWED) {
			test(`${id} ${name} is allowed`, async () => {
				expect((await refusal(tool, args(text))).message).toBeNull();
			});
		}
	}
});

describe('#4220 AC7 multi-line scripts are refused (red pins)', () => {
	for (const [id, tool, args] of SURFACES) {
		for (const [name, text] of REFUSED) {
			test(`${id} ${name} is refused`, async () => {
				const { message } = await refusal(tool, args(text));
				const row = `${id}/${name}`;
				const result =
					message !== null && REFUSAL.test(message)
						? `AC7 REFUSED ${row}`
						: `AC7 NOT REFUSED ${row}: got ${message ?? 'allow'}`;
				expect(result).toBe(`AC7 REFUSED ${row}`);
			});
		}
	}
});

describe('#4220 AC7 a patch with a trailing backslash stays allowed (controls)', () => {
	for (const [id, tool, args] of PATCH_SURFACES) {
		test(`${id} prose with a trailing backslash is allowed`, async () => {
			const { message } = await refusal(tool, args(patchOf(PATCH_PROSE)));
			const row = `${id}/prose-continuation`;
			const result =
				message === null
					? `AC7 ALLOWED ${row}`
					: `AC7 OVER-REFUSED ${row}: got ${message}`;
			expect(result).toBe(`AC7 ALLOWED ${row}`);
		});
	}
});

describe('#4220 AC7 usage text stays allowed (controls)', () => {
	const usage =
		'Usage:\n\n    bunx opencode-swarm run <command>\n\nreset clears state';
	const rows: [string, string, Record<string, unknown>][] = [
		['write.content', 'write', SURFACES[0][2](usage)],
		...PATCH_SURFACES.map(
			([id, tool, args]): [string, string, Record<string, unknown>] => [
				id,
				tool,
				args(patchOf(usage.split('\n'))),
			],
		),
	];
	for (const [id, tool, args] of rows) {
		test(`${id} usage text is allowed`, async () => {
			const { message } = await refusal(tool, args);
			const row = `${id}/usage`;
			const result =
				message === null
					? `AC7 ALLOWED ${row}`
					: `AC7 OVER-REFUSED ${row}: got ${message}`;
			expect(result).toBe(`AC7 ALLOWED ${row}`);
		});
	}
});

describe('#4220 AC7 a continued call in a patch is refused (red pins)', () => {
	for (const [id, tool, args] of PATCH_SURFACES) {
		for (const [name, lines] of PATCH_REFUSED) {
			test(`${id} ${name} is refused`, async () => {
				const { message } = await refusal(tool, args(patchOf(lines)));
				const row = `${id}/${name}`;
				const result =
					message !== null && REFUSAL.test(message)
						? `AC7 REFUSED ${row}`
						: `AC7 NOT REFUSED ${row}: got ${message ?? 'allow'}`;
				expect(result).toBe(`AC7 REFUSED ${row}`);
			});
		}
	}
});

describe('#4220 AC7 the payload check is bounded (red pin)', () => {
	test('256 KB of repeated CLI names is decided in under 1500 ms', async () => {
		const unit = 'opencode-swarm ';
		const big = unit.repeat(Math.ceil((256 * 1024) / unit.length));
		const [, tool, args] = SURFACES[0];
		await refusal(tool, args('warm up\n'));
		// Best of two, so that a busy machine does not decide the row.
		const first = await refusal(tool, args(big));
		const second = await refusal(tool, args(big));
		const ms = Math.round(Math.min(first.ms, second.ms));
		const message = first.message ?? second.message;
		const result =
			message === null && ms < 1500
				? 'AC7 BOUNDED write.content'
				: `AC7 SLOW OR REFUSED write.content: got ${ms} ms, ${message ?? 'allow'}, want allow under 1500 ms`;
		expect(result).toBe('AC7 BOUNDED write.content');
	}, 60_000);
});
