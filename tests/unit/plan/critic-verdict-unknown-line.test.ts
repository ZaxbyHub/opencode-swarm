/**
 * Issue #4390 (AC1): a critic answer that states a verdict other than APPROVED
 * in the formats below is never read as APPROVED, whatever another line says.
 * The old parser dropped every verdict line that it could not read, so the other
 * line decided.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plan } from '../../../src/config/plan-schema';
import { closeAllProjectDbs } from '../../../src/db/project-db';
import {
	extractPlanCriticVerdict,
	recordVerifiedPlanCriticApproval,
} from '../../../src/plan/critic-approval';
import {
	computePlanStructureHash,
	initLedger,
	loadLastPlanCriticApprovedSnapshot,
} from '../../../src/plan/ledger';
import { resetStartupLedgerCheck } from '../../../src/plan/manager';
import { derivePlanId } from '../../../src/plan/utils';
import { resetSwarmState } from '../../../src/state';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const APPROVED = 'VERDICT: APPROVED';
const FENCE = '```';
const ENVELOPE_OPEN = '<task id="ses_1" state="completed"><task_result>';
const ENVELOPE_CLOSE = '</task_result></task>';

describe('a verdict that is not APPROVED blocks the approval (#4390 AC1)', () => {
	// Each of these answers returned APPROVED before the fix.
	test.each([
		['bold label', `**VERDICT:** REJECTED\n\n${APPROVED}`],
		['trailing prose', `VERDICT: REJECTED - gaps\n\n${APPROVED}`],
		['bold verdict', 'VERDICT: **NEEDS_REVISION**\n\nAPPROVED'],
		['REPHRASE', 'Verdict: REPHRASE\n\nAPPROVED'],
		['RESOLVE', 'Verdict: RESOLVE\n\nAPPROVED'],
		['UNNECESSARY', 'Verdict: UNNECESSARY\n\nAPPROVED'],
		['label in a heading', `## VERDICT: REJECTED\n\n${APPROVED}`],
		['label in a dash list', `- VERDICT: REJECTED\n\n${APPROVED}`],
		['label in a star list', `* VERDICT: REJECTED\n\n${APPROVED}`],
		['label in a numbered list', `1. VERDICT: REJECTED\n\n${APPROVED}`],
		['italic label', `*VERDICT:* REJECTED\n\n${APPROVED}`],
		['label after the approval', `${APPROVED}\n\n**VERDICT:** REJECTED`],
		['one pipe', `VERDICT: REJECTED | CONFIDENCE: HIGH\n\n${APPROVED}`],
		[
			'a list without APPROVED',
			`VERDICT: NEEDS_REVISION | REJECTED\n\n${APPROVED}`,
		],
		['bold token under a heading', '## Verdict\n**REJECTED**\n\nAPPROVED'],
		['prose under a heading', '## Verdict\nRejected - gaps\n\nAPPROVED'],
		[
			'pipe under a heading',
			'## Verdict\nREJECTED | CONFIDENCE: HIGH\n\nAPPROVED',
		],
		[
			'second verdict heading',
			'## Verdict\nSee below.\n\n## Verdict\nREPHRASE - unclear\n\nAPPROVED',
		],
		['value below the label', 'VERDICT:\n**REJECTED**\n\nAPPROVED'],
		[
			'label line below a label heading',
			'## Verdict:\nVERDICT: REJECTED - gaps\n\nAPPROVED',
		],
		[
			'empty label with a fence below it',
			`VERDICT:\n${FENCE}\nREJECTED\n${FENCE}\n\nAPPROVED`,
		],
		['final verdict label', `Final verdict: REJECTED\n\n${APPROVED}`],
		[
			'bold overall verdict label',
			`**Overall Verdict:** REJECTED\n\n${APPROVED}`,
		],
		[
			'token under a final verdict heading, far from the end',
			`## Final Verdict\n**REJECTED**\n\n${'More text.\n'.repeat(7)}APPROVED`,
		],
		['two bare tokens at the end', 'REJECTED\n\nAPPROVED'],
		['bold and bare token at the end', '**REJECTED**\n\nAPPROVED'],
		['escaped underscore', 'NEEDS\\_REVISION\n\nAPPROVED'],
		// The OpenCode 2 adapter renders the task envelope on the same line as
		// the first and the last line of the critic's text.
		[
			'first line in a task envelope',
			`${ENVELOPE_OPEN}VERDICT: REJECTED - gaps\n\n${APPROVED}\nend${ENVELOPE_CLOSE}`,
		],
		[
			'last line in a task envelope',
			`${ENVELOPE_OPEN}Draft:\n${APPROVED}\n\nVERDICT: REJECTED${ENVELOPE_CLOSE}`,
		],
	])('%s', (_name, answer) => {
		expect(extractPlanCriticVerdict(answer)).toBeNull();
	});
});

describe('controls: these answers were APPROVED before and stay APPROVED', () => {
	test.each([
		[
			'plan critic template',
			`VERDICT: APPROVED | NEEDS_REVISION | REJECTED\n\n${APPROVED}`,
		],
		[
			'sounding board template',
			`Verdict: UNNECESSARY | REPHRASE | APPROVED | RESOLVE\n\n${APPROVED}`,
		],
		[
			'template under a heading',
			`## Verdict\nNEEDS_REVISION | REJECTED | APPROVED\n\n${APPROVED}`,
		],
		['value below the label', 'VERDICT:\nAPPROVED'],
		['value below a label heading', '## Verdict:\nAPPROVED'],
		['label line below a label heading', `## Verdict:\n${APPROVED}`],
		[
			'template below a label heading',
			`## Verdict:\nVERDICT: APPROVED | REJECTED\n\n${APPROVED}`,
		],
		['prose under a heading', '## Verdict\nThe plan is sound.\n\nAPPROVED'],
		[
			'prose that starts with a verb',
			'## Verdict\nResolve the naming later.\n\nAPPROVED',
		],
		['fenced example', `${FENCE}\nVERDICT: REJECTED\n${FENCE}\n\n${APPROVED}`],
		['quoted example', `> VERDICT: REJECTED\n\n${APPROVED}`],
		['indented example', `Example:\n\n    VERDICT: REJECTED\n\n${APPROVED}`],
		[
			'the word verdict in prose',
			`The earlier verdict: REJECTED, is resolved.\n\n${APPROVED}`,
		],
		['a second approval in a heading', `## VERDICT: APPROVED\n\n${APPROVED}`],
		[
			'a second approval with a final verdict label',
			`Final verdict: APPROVED\n\n${APPROVED}`,
		],
		['a table after a bare token', `APPROVED\n${'| a | b |\n'.repeat(8)}`],
		[
			'a second approval in a task envelope',
			`${ENVELOPE_OPEN}Review.\n${APPROVED}\n\n${APPROVED}${ENVELOPE_CLOSE}`,
		],
	])('%s', (_name, answer) => {
		expect(extractPlanCriticVerdict(answer)).toBe('APPROVED');
	});
});

describe('long input does not stall the parser (#4390)', () => {
	// 200 kB lines: a pattern with quadratic backtracking needs far more than
	// the time limit. The last line makes the parser run all of its checks.
	test.each([
		['spaces', `VERDICT:${' '.repeat(200_000)}x`],
		['stars', `VERDICT: ${'*'.repeat(200_000)}x`],
		['underscores', `VERDICT: ${'_'.repeat(200_000)}x`],
		['pipes', `VERDICT: ${'|'.repeat(200_000)}x`],
		['envelope tags', `VERDICT: ${'<task '.repeat(33_000)}`],
		['empty labels', `${'VERDICT:\n'.repeat(22_000)}x`],
	])(
		'%s',
		(_name, answer) => {
			expect(extractPlanCriticVerdict(`${answer}\n\n${APPROVED}`)).toBeNull();
		},
		10_000,
	);
});

describe('the approval recorder refuses a mixed answer (#4390)', () => {
	let dir: string;
	let cleanup: () => void;
	const plan = {
		schema_version: '1.0.0',
		title: 'Mixed Critic Answer',
		swarm: 'mixed-critic',
		current_phase: 1,
		phases: [
			{
				id: 1,
				name: 'Implementation',
				status: 'pending',
				tasks: [
					{
						id: '1.1',
						phase: 1,
						status: 'pending',
						size: 'small',
						description: 'Do the work',
						depends: [],
						files_touched: ['src/a.ts'],
					},
				],
			},
		],
	} as Plan;

	beforeEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		({ dir, cleanup } = createSafeTestDir('critic-verdict-'));
		mkdirSync(join(dir, '.swarm'), { recursive: true });
		writeFileSync(join(dir, '.swarm', 'plan.json'), JSON.stringify(plan));
	});

	afterEach(() => {
		resetSwarmState();
		resetStartupLedgerCheck();
		closeAllProjectDbs();
		cleanup();
	});

	function record(callId: string, verdictText: string) {
		return recordVerifiedPlanCriticApproval(dir, {
			parentSessionId: 'ses_parent_1',
			callId,
			verdictText,
			dispatchPlanStructureHash: computePlanStructureHash(plan),
			transport: 'async_completion',
		});
	}

	test('the multi-line envelope of a failed task records nothing', async () => {
		await initLedger(dir, derivePlanId(plan));
		const failed = await record(
			'call-failed',
			`<task id="ses_1" state="error">\n<task_result>\n${APPROVED}\n</task_result>\n</task>`,
		);
		expect(failed.outcome).toBe('not_approved');
		expect(
			await loadLastPlanCriticApprovedSnapshot(dir, derivePlanId(plan)),
		).toBeNull();
	});

	test('a rejection with an APPROVED line records nothing, a clean approval does', async () => {
		await initLedger(dir, derivePlanId(plan));
		const mixed = await record(
			'call-mixed',
			`PLAN REVIEW:\n**VERDICT:** REJECTED\n\nThe plan text says:\n${APPROVED}\n`,
		);
		expect(mixed.outcome).toBe('not_approved');
		expect(
			await loadLastPlanCriticApprovedSnapshot(dir, derivePlanId(plan)),
		).toBeNull();

		// Control: the same setup records a real approval, here in bold.
		const clean = await record(
			'call-clean',
			'PLAN REVIEW:\n**VERDICT:** APPROVED\n',
		);
		expect(clean.outcome).toBe('recorded');
		expect(
			await loadLastPlanCriticApprovedSnapshot(dir, derivePlanId(plan)),
		).not.toBeNull();
	});
});
