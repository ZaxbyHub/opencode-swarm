/**
 * #4391 AC2: a background answer of critic_drift_verifier,
 * critic_hallucination_verifier or critic_architecture_supervisor is gate proof
 * only when it is positive. Before the fix every answer wrote the gate.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { seedStageAPassed } from '../../helpers/task-workflow-evidence';
import {
	type CriticFixture,
	deliver,
	gateState,
	openCriticFixture,
	seedCriticRecord,
	seedTaskWithReviewerProof,
	storedOutcome,
	TASK,
} from './_critic-verdict-4379-helpers';

const TEXT_ROLES = ['critic_drift_verifier', 'critic_hallucination_verifier'];
const SUPERVISOR = 'critic_architecture_supervisor';
const LONG = 'x'.repeat(21_000);

const report = (verdict: string, description = 'none') =>
	JSON.stringify(
		{ verdict, findings: [{ description }], knowledge_recommendations: [] },
		null,
		2,
	);

/** [role, name, answer, the words of the notice that say why] */
const REFUSED: [string, string, string, string][] = [
	...TEXT_ROLES.flatMap((role): [string, string, string, string][] => [
		[role, 'NEEDS_REVISION', 'VERDICT: NEEDS_REVISION', 'NEEDS_REVISION'],
		[role, 'no verdict', 'All tasks are ALIGNED.', 'no parseable verdict'],
		[
			role,
			'two different verdicts',
			'VERDICT: APPROVED\nVERDICT: NEEDS_REVISION',
			'no parseable verdict',
		],
		[
			role,
			'a truncated APPROVED',
			`VERDICT: APPROVED\n${LONG}\nVERDICT: NEEDS_REVISION`,
			'truncated',
		],
	]),
	[SUPERVISOR, 'REJECT', report('REJECT'), 'verdict REJECT'],
	[SUPERVISOR, 'another word', report('APPROVED'), 'no parseable verdict'],
	[SUPERVISOR, 'no JSON', 'VERDICT: APPROVED', 'no parseable verdict'],
	[
		SUPERVISOR,
		'text around the JSON',
		`An example is ${report('APPROVE')}`,
		'no parseable verdict',
	],
	[
		SUPERVISOR,
		'two verdict keys',
		'{"verdict": "REJECT", "verdict": "APPROVE"}',
		'no parseable verdict',
	],
	[SUPERVISOR, 'JSON without a verdict', 'null', 'no parseable verdict'],
	[SUPERVISOR, 'a truncated APPROVE', report('APPROVE', LONG), 'truncated'],
];

const ACCEPTED: [string, string, string][] = [
	...TEXT_ROLES.map((role): [string, string, string] => [
		role,
		'APPROVED',
		'PHASE 1 VERIFICATION:\nVERDICT: APPROVED',
	]),
	[SUPERVISOR, 'APPROVE', report('APPROVE')],
	[
		SUPERVISOR,
		'APPROVE in a code fence, with a quoted verdict key',
		`\`\`\`json\n${report('APPROVE', 'the task wrote {"verdict": "REJECT"}')}\n\`\`\``,
	],
	// The phase gate lets CONCERNS pass by default, so the task gate does too.
	[SUPERVISOR, 'CONCERNS', report('CONCERNS')],
];

let fixture: CriticFixture;
let directory: string;

beforeEach(() => {
	fixture = openCriticFixture('bg-verifier-verdict-');
	directory = fixture.directory;
});

afterEach(() => fixture.cleanup());

async function expectRefused(role: string, answer: string, named: string) {
	const generation = await seedTaskWithReviewerProof(directory);
	await seedCriticRecord(directory, role, 'ses_verifier', generation);
	const before = await gateState(directory);

	await deliver(directory, 'ses_verifier', answer);

	expect(await gateState(directory)).toEqual(before);
	const stored = storedOutcome(directory, 'ses_verifier');
	expect(stored.status).toBe('consumed');
	expect(stored.outcome).toBe('rejected');
	expect(stored.notice).toContain(
		`background ${role} answer for task ${TASK} is not proof`,
	);
	expect(stored.notice).toContain(named);
	return stored.notice;
}

describe('#4391 AC2: a verifier answer that is not positive is no gate proof', () => {
	for (const [role, name, answer, named] of REFUSED) {
		test(`${role} answering ${name} is rejected and changes no gate state`, async () => {
			const notice = await expectRefused(role, answer, named);
			expect(notice).toContain(
				role === SUPERVISOR
					? 'a new run that returns {"verdict": "APPROVE"}'
					: 'a new run that returns VERDICT: APPROVED',
			);
			// The texts of the other critics are not for these roles.
			expect(notice).not.toContain('MODE: ANALYZE');
			expect(notice).not.toContain('approve_retry_sounding_board');
			expect(notice).not.toContain('…');
		});
	}

	test('CONCERNS is refused when it may not complete a phase', async () => {
		fs.mkdirSync(path.join(directory, '.opencode'));
		fs.writeFileSync(
			path.join(directory, '.opencode', 'opencode-swarm.json'),
			JSON.stringify({
				architectural_supervision: { allow_concerns_to_complete: false },
			}),
		);
		await expectRefused(SUPERVISOR, report('CONCERNS'), 'verdict CONCERNS');
	});

	for (const role of [...TEXT_ROLES, SUPERVISOR]) {
		test(`the longest reason of ${role} is shown without a cut`, async () => {
			const longTask = `1${'.12'.repeat(20)}`;
			const generation = await seedStageAPassed(directory, longTask);
			await seedCriticRecord(directory, role, 'ses_long', generation, longTask);

			await deliver(directory, 'ses_long', LONG);

			const { outcome, reason, notice } = storedOutcome(directory, 'ses_long');
			expect(outcome).toBe('rejected');
			expect(reason.length).toBeLessThan(240);
			expect(notice).toContain(reason);
		});
	}
});

describe('#4391 AC2: a positive verifier answer still records the gate', () => {
	for (const [role, name, answer] of ACCEPTED) {
		test(`${role} answering ${name}`, async () => {
			const generation = await seedTaskWithReviewerProof(directory);
			await seedCriticRecord(directory, role, 'ses_verifier', generation);

			await deliver(directory, 'ses_verifier', answer);

			const { gates, requiredGates } = await gateState(directory);
			expect(gates?.[role]).toBeDefined();
			expect(requiredGates).toContain(role);
			expect(storedOutcome(directory, 'ses_verifier').outcome).toBe('accepted');
		});
	}
});
