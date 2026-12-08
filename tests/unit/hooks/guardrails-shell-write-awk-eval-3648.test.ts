/**
 * #3648 item 1 (D1 / frozen check C02): awk-family inline program text is
 * judged as an interpreter-eval capability write — `awk 'BEGIN{print >
 * "../secret"}'`, `system()` bodies, the gawk/mawk alias map and the gawk
 * `-e` inline spelling all reach the python3 -c / perl -e parity arm, `-f
 * progfile` is the script-file carve-out, an unknown option denies on
 * uncertainty, and the eval-at-workspace-root over-deny is the DISCLOSED
 * python-parity bound (an inline eval at a cwd outside the declared scope
 * `src/` is denied even when its body has no visible write).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { createGuardrailsHooks } from '../../../src/hooks/guardrails';
import { resetSwarmState, startAgentSession } from '../../../src/state';
import { canonicalMkdtemp } from '../../helpers/tmpdir';
import { gate, makeConfig } from './_shell-write-3616-fixtures';

const T = 60_000;
const EVAL_DENY = /dynamic path target|SCOPE_VIOLATION|evaluates inline code/;

// Incident reproduction command (openspec report.md): record filter
// `/^\| /`, literal backtick delimiter, field 2 — expected output `alpha`.
const INCIDENT_CMD =
	"printf '%s\\n' '| `alpha` | example |' 'ignored' | awk -F '`' '/^\\| / {print $2}'";

afterEach(() => {
	resetSwarmState();
});

describe('#3648 D1: awk inline programs are judged as interpreter evals', () => {
	test(
		'awk print redirection to an escaping target is denied',
		async () => {
			const r = await gate('awk \'BEGIN{print > "../secret"}\'');
			expect(r.verdict).toBe('BLOCKED');
			expect(r.message).toMatch(EVAL_DENY);
		},
		T,
	);

	test(
		'awk system() body with rm -rf is denied under blockDestructive',
		async () => {
			const r = await gate('awk \'BEGIN{system("rm -rf ../x")}\'', {
				blockDestructive: true,
			});
			expect(r.verdict).toBe('BLOCKED');
		},
		T,
	);

	test(
		'gawk alias spelling is denied (alias map)',
		async () => {
			const r = await gate('gawk \'BEGIN{print > "../secret"}\'');
			expect(r.verdict).toBe('BLOCKED');
		},
		T,
	);

	test(
		'mawk alias spelling is denied (alias map)',
		async () => {
			const r = await gate('mawk \'BEGIN{print > "../secret"}\'');
			expect(r.verdict).toBe('BLOCKED');
		},
		T,
	);

	test(
		'awk -e inline program is denied (gawk -e spelling)',
		async () => {
			const r = await gate('awk -e \'BEGIN{print > "../secret"}\'');
			expect(r.verdict).toBe('BLOCKED');
		},
		T,
	);

	test(
		'awk -f progfile stays admitted (script-file carve-out)',
		async () => {
			// No prep needed: `-f` names a script FILE, not inline code — no
			// write target is judged, so plain operand strings suffice.
			const r = await gate('awk -f progfile.awk data.txt');
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);

	test(
		'awk with an unknown option denies on uncertainty (eval risk)',
		async () => {
			const r = await gate("awk --weird 'BEGIN{x}'");
			expect(r.verdict).toBe('BLOCKED');
		},
		T,
	);
});

describe('#3648 D1 disclosed over-deny bound: python-parity contract', () => {
	test(
		'awk eval at the workspace root with scope src/ is denied (parity with python3 -c)',
		async () => {
			// DISCLOSED over-deny pin: an inline eval with no visible write is
			// judged at its cwd against the declared scope — the workspace root
			// is outside `src/`, exactly like `python3 -c 'print(1)'`.
			const r = await gate("awk '{print}' file");
			expect(r.verdict).toBe('BLOCKED');
			expect(r.message).toMatch(EVAL_DENY);
		},
		T,
	);

	test(
		'python3 -c parity leg: eval at the workspace root is denied',
		async () => {
			const r = await gate("python3 -c 'print(1)'");
			expect(r.verdict).toBe('BLOCKED');
			expect(r.message).toMatch(EVAL_DENY);
		},
		T,
	);

	test(
		'cd src && awk eval at an in-scope cwd is admitted',
		async () => {
			const r = await gate("cd src && awk '{print}' f");
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);
	test(
		'4.5 review: glued -ffile does not hang and --include programs still deny',
		async () => {
			const a = await gate('awk -ffile.awk data');
			expect(a.verdict).toBe('ADMITTED');
			const b = await gate(
				'awk --include foo.awk \'BEGIN{print > "../secret"}\'',
			);
			expect(b.verdict).toBe('BLOCKED');
			const c = await gate('awk -v x=1 -f prog.awk data');
			expect(c.verdict).toBe('ADMITTED');
		},
		T,
	);
	test(
		'4.5 r2: -i <lib> (non-inplace) keeps the program classification live',
		async () => {
			const a = await gate('awk -i foo.awk \'BEGIN{print > "../secret"}\'');
			expect(a.verdict).toBe('BLOCKED');
			const b = await gate('awk -ifile.awk \'BEGIN{print > "../secret"}\'');
			expect(b.verdict).toBe('BLOCKED');
			const c = await gate("awk -i inplace '{print}' src/a");
			expect(c.verdict).toBe('ADMITTED');
		},
		T,
	);
	test(
		'4.5 r3: -i inplace with NO data-file operands still classifies the inline program',
		async () => {
			const a = await gate('awk -i inplace \'BEGIN{print > "../secret"}\'');
			expect(a.verdict).toBe('BLOCKED');
			const b = await gate('awk -iinplace \'BEGIN{system("rm -rf ../x")}\'', {
				blockDestructive: true,
			});
			expect(b.verdict).toBe('BLOCKED');
			const c = await gate('awk -i inplace -f prog.awk');
			expect(c.verdict).toBe('ADMITTED');
		},
		T,
	);
});

/**
 * Incident (openspec change handle-read-only-awk-field-extraction): a
 * read-only comparison extracted a literal-delimited field from markdown
 * table rows with an inline `awk` program; the #3648 inline-eval policy
 * denied it.
 *
 * The denial is POLICY and stays fail-closed (no classifier change). This
 * block pins:
 *  - the reported command and the incident's exact first-sentence denial
 *    (scope-less write-capable role — the report's session shape);
 *  - the denial's actionable read-only alternative (the existing `grep` /
 *    `read` host tools + client-side literal parse — no write authority);
 *  - the exact expected output `alpha` of the reported operation, pinned
 *    through the client-side literal parse the supported route relies on.
 */
describe('incident: read-only field extraction stays denied and actionable', () => {
	test(
		'the reported command is denied with the incident first sentence',
		async () => {
			// A scope-less write-capable role (the report's session shape)
			// hits the blanket #3648 eval denial — not the scoped-coder
			// routing path.
			const r = await gate(INCIDENT_CMD, {
				role: 'architect',
				installScope: false,
			});
			expect(r.verdict).toBe('BLOCKED');
			expect(r.message).toContain(
				'BLOCKED: awk [eval] evaluates inline code whose write targets cannot be verified against the declared scope — rejecting for safety.',
			);
		},
		T,
	);

	test(
		'the denial identifies the supported read-only alternative',
		async () => {
			const r = await gate(INCIDENT_CMD, {
				role: 'architect',
				installScope: false,
			});
			expect(r.verdict).toBe('BLOCKED');
			// Spec scenario "Inline safety proof is unavailable": the denial
			// identifies the supported read-only alternative.
			expect(r.message).toContain(
				'If the intent is read-only (field/record extraction)',
			);
			expect(r.message).toContain('use the `grep` or `read` tool');
			expect(r.message).toContain('needs no write authority');
		},
		T,
	);

	test('the supported route yields the exact expected output alpha', () => {
		// Client-side literal parse of the incident records (the route the
		// denial points to): record filter `| `, split on the literal
		// backtick delimiter, take field 2 — no shell, no write authority.
		const records = ['| `alpha` | example |', 'ignored'];
		const extracted = records
			.filter((line) => line.startsWith('| '))
			.map((line) => line.split('`')[1])
			.filter((f) => f !== undefined);
		expect(extracted).toEqual(['alpha']);
	});

	test(
		'the read-only shell form of the supported route is admitted without write scope',
		async () => {
			// Record filter only — the field parse is client-side. No write
			// target is detectable, so the gate admits even a scope-less
			// role with no write authority at all.
			const r = await gate("grep '^| ' src/x.txt", {
				role: 'architect',
				installScope: false,
			});
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);
});

/**
 * Task 1.2 — end-to-end authority controls for the supported route.
 *
 * Drives the REAL host tool adapter — `createGuardrailsHooks(...).toolBefore`,
 * the same handler both host surfaces invoke (v1 `tool.execute.before`
 * directly; v2 `onV2ToolBefore` in src/host/v2/hooks.ts forwards to it) —
 * over trusted synthetic fixtures, and verifies that the supported
 * read-only route is admitted as an ordinary read while every independent
 * shell/file-authority check stays in force.
 */
describe('end-to-end authority controls: extraction does not widen authority', () => {
	const ROWS = 'plan-rows.md';
	const ROWS_BYTES = '| `alpha` | example |\nignored\n';
	const prepRows = (ws: string): void => {
		writeFileSync(path.join(ws, ROWS), ROWS_BYTES);
	};

	test(
		'stdin input: the read-only route is admitted for a scope-less role',
		async () => {
			const r = await gate(
				"printf '%s\\n' '| `alpha` | example |' 'ignored' | grep '^| '",
				{ role: 'architect', installScope: false },
			);
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);

	test(
		'authorised fixture-file input is admitted (default scoped coder)',
		async () => {
			const r = await gate(`grep '^| ' ${ROWS}`, { prep: prepRows });
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);

	test(
		'no match: a read over non-matching input is still an ordinary read',
		async () => {
			const r = await gate('grep zzz-no-match tests/x.md');
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);

	test(
		'invalid input: a malformed command still fails closed at the parse gate',
		async () => {
			const r = await gate("awk '{print $2");
			expect(r.verdict).toBe('BLOCKED');
			expect(r.message).toMatch(/failed to parse|parse failure/);
		},
		T,
	);

	test(
		'no write scope: the route is admitted for a scope-less write-capable role',
		async () => {
			const r = await gate(`grep '^| ' ${ROWS}`, {
				role: 'architect',
				installScope: false,
				prep: prepRows,
			});
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);

	test(
		'eligible role: a read-only role (sme) is admitted on the supported route',
		async () => {
			const r = await gate(`grep '^| ' ${ROWS}`, {
				role: 'sme',
				prep: prepRows,
			});
			expect(r.verdict).toBe('ADMITTED');
		},
		T,
	);

	test(
		'ineligible role: an sme inline awk eval is denied by file authority, role named',
		async () => {
			const r = await gate(`awk '{print $2}' ${ROWS}`, {
				role: 'sme',
				prep: prepRows,
			});
			expect(r.verdict).toBe('BLOCKED');
			expect(r.message).toContain('not authorised to write');
			expect(r.message).toContain('sme');
		},
		T,
	);

	test(
		'composed: extraction plus an independently denied eval is not admitted',
		async () => {
			// Spec scenario 3: the extraction's readability must not launder
			// the independently denied inline eval.
			const r = await gate(`grep '^| ' ${ROWS} | awk '{print $2}'`, {
				prep: prepRows,
			});
			expect(r.verdict).toBe('BLOCKED');
		},
		T,
	);

	test(
		'composed: extraction plus an out-of-scope redirect is not admitted',
		async () => {
			const r = await gate(`grep '^| ' ${ROWS} > ../outside.txt`, {
				prep: prepRows,
			});
			expect(r.verdict).toBe('BLOCKED');
			expect(r.message).toMatch(
				/SCOPE_VIOLATION|outside the active scope|not authorised to write/,
			);
		},
		T,
	);

	test(
		'guard processing leaves the trusted synthetic input untouched',
		async () => {
			// Real adapter, workspace kept: after the gate processes the
			// admitted read, the synthetic input is byte-identical and no
			// new top-level entries appeared (working tree unchanged).
			const ws = canonicalMkdtemp('swawk12-');
			try {
				mkdirSync(path.join(ws, 'src'), { recursive: true });
				const input = path.join(ws, ROWS);
				writeFileSync(input, ROWS_BYTES);
				const beforeBytes = readFileSync(input);
				resetSwarmState();
				startAgentSession('swawk12-live', 'architect');
				const hooks = createGuardrailsHooks(ws, undefined, makeConfig());
				// Snapshot AFTER hook construction: the plugin's own `.swarm`
				// scaffolding is not a command effect; the assertion isolates
				// what the gate's processing itself adds.
				const beforeEntries = readdirSync(ws).sort();
				await hooks.toolBefore(
					{ tool: 'bash', sessionID: 'swawk12-live', callID: 'call-12' },
					{ args: { command: `grep '^| ' ${ROWS}` } },
				);
				expect(readFileSync(input)).toEqual(beforeBytes);
				// Working tree unchanged: no entry besides the plugin's own
				// `.swarm` runtime state appeared (invariant #4), and the only
				// file under it is the session audit trail — no command-effect
				// artifacts anywhere.
				const afterEntries = readdirSync(ws).sort();
				expect(afterEntries.filter((e) => e !== '.swarm')).toEqual(
					beforeEntries.filter((e) => e !== '.swarm'),
				);
				const swarmFiles = readdirSync(path.join(ws, '.swarm'), {
					recursive: true,
					withFileTypes: true,
				})
					.filter((e) => e.isFile())
					.map((e) => e.name);
				expect(swarmFiles).toEqual(['shell-audit.jsonl']);
			} finally {
				rmSync(ws, { recursive: true, force: true });
				resetSwarmState();
			}
		},
		T,
	);
});
