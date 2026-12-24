import { afterEach, beforeEach, describe, it } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { closeAllProjectDbs } from '../../src/db/project-db.js';
import {
	executePhaseComplete,
	phaseCompleteReceiptInternals,
} from '../../src/tools/phase-complete.js';
import { type CwdSandbox, enterCwdSandbox } from '../helpers/cwd-sandbox';
import {
	createConfig,
	writeGateEvidence,
	writeRetroBundle,
} from '../unit/tools/_phase-complete-test-helpers.js';

function createRelativeTempDir(): string {
	if (!cwdSandbox) throw new Error('Missing test sandbox');
	const dir = fs.mkdtempSync(path.join(cwdSandbox.cwd, 'pc-e2e-'));
	return path.relative(cwdSandbox.cwd, dir);
}

// This suite builds cwd-relative workspaces (the code under test resolves
// paths against process.cwd()), so every test runs with its cwd in a
// throwaway sandbox, never in the plugin checkout.
let cwdSandbox: CwdSandbox | undefined;
beforeEach(() => {
	cwdSandbox = enterCwdSandbox('pc-e2e-');
});
afterEach(() => {
	cwdSandbox?.restore();
	cwdSandbox = undefined;
});

describe('issue #4224: receipt policy rejection recovery', () => {
	type Transition = typeof phaseCompleteReceiptInternals.recordPhaseCloseIntent;
	type Result = Awaited<ReturnType<Transition>>;
	type Boundary = 'intent' | 'closed';
	type Guard = 'phase-required' | 'absent-scope' | 'ambiguous-session';
	const boundaries: Boundary[] = ['intent', 'closed'];
	const details: Record<Guard, string> = {
		'phase-required': 'phase is required',
		'absent-scope': 'no exact receipt lifecycle scope exists',
		'ambiguous-session': 'scope is ambiguous without an exact session',
	};

	function setup(ok: boolean, message: string): void {
		if (!ok) throw new Error(`SETUP_4224: ${message}`);
	}

	async function run(
		boundary: Boundary,
		deliver: (
			original: Transition,
			args: Parameters<Transition>,
		) => Promise<Result>,
		ambiguous = false,
	) {
		const dir = createRelativeTempDir();
		const originalIntent = phaseCompleteReceiptInternals.recordPhaseCloseIntent;
		const originalClosed = phaseCompleteReceiptInternals.commitPhaseClosed;
		const delivered: Result[] = [];
		try {
			const planPath = path.join(dir, '.swarm', 'plan.json');
			fs.writeFileSync(path.join(dir, '.git'), 'gitdir: fixture');
			fs.mkdirSync(path.join(dir, '.opencode'), { recursive: true });
			fs.mkdirSync(path.join(dir, '.swarm'), { recursive: true });
			fs.writeFileSync(
				path.join(dir, '.opencode', 'opencode-swarm.json'),
				createConfig(),
			);
			fs.writeFileSync(
				planPath,
				JSON.stringify({
					title: 'Policy plan',
					swarm: 'default',
					schema_version: '1.0.0',
					current_phase: 2,
					phases: [
						{
							id: 2,
							name: 'Policy lifecycle',
							status: 'in_progress',
							tasks: [
								{
									id: '2.1',
									phase: 2,
									status: 'completed',
									size: 'small',
									description: 'Completed policy work',
									depends: [],
									files_touched: [],
								},
							],
						},
					],
				}),
			);
			writeRetroBundle(dir, 2);
			writeGateEvidence(dir, 2);
			if (ambiguous) {
				for (const session of ['sess-a', 'sess-b']) {
					const seeded = await originalIntent(
						dir,
						'Phase 2: Policy lifecycle [IN PROGRESS]',
						session,
						undefined,
						2,
					);
					setup(seeded.ok, `could not seed intent for ${session}`);
				}
			}
			const original = boundary === 'intent' ? originalIntent : originalClosed;
			const seam = (async (...args: Parameters<Transition>) => {
				const result = await deliver(original, args);
				delivered.push(result);
				return result;
			}) as Transition;
			if (boundary === 'intent')
				phaseCompleteReceiptInternals.recordPhaseCloseIntent = seam;
			else phaseCompleteReceiptInternals.commitPhaseClosed = seam;

			const output = JSON.parse(
				await executePhaseComplete(
					{ phase: 2, sessionID: 'sess-4224', callerAgent: 'architect' },
					dir,
					dir,
				),
			);
			setup(
				delivered.length === 1,
				`${boundary} seam calls=${delivered.length}, reason=${output.reason}`,
			);
			const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
			return {
				output,
				result: delivered[0],
				planStatus: plan.phases[0].status as string,
			};
		} finally {
			phaseCompleteReceiptInternals.recordPhaseCloseIntent = originalIntent;
			phaseCompleteReceiptInternals.commitPhaseClosed = originalClosed;
			closeAllProjectDbs();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}

	async function runGuard(boundary: Boundary, guard: Guard) {
		const observed = await run(
			boundary,
			(original, [dir, label, session, task, phaseId]) => {
				if (guard === 'phase-required')
					return original(dir, '   ', session, task, phaseId);
				if (guard === 'absent-scope')
					return original(dir, 'Phase 99: Absent', undefined, undefined, 99);
				return original(dir, label, undefined, undefined, phaseId);
			},
			guard === 'ambiguous-session',
		);
		const { result } = observed;
		setup(
			!result.ok &&
				result.code === 'receipt_policy_rejected' &&
				result.detail.includes(details[guard]),
			`${boundary}/${guard} wrong guard result: ${JSON.stringify(result)}`,
		);
		return observed;
	}

	const badKind = (kind: unknown) =>
		typeof kind !== 'string' || !kind.trim() || kind === 'retry';
	const planStatusFor = (boundary: Boundary) =>
		boundary === 'intent' ? 'in_progress' : 'complete';

	it('AC1: policy rejections are distinct, corrective and preserve plan state', async () => {
		const failures: string[] = [];
		const reasons: unknown[] = [];
		for (const boundary of boundaries) {
			const { output, planStatus } = await runGuard(boundary, 'phase-required');
			const check = (ok: boolean, name: string) => {
				if (!ok) failures.push(`${boundary}:${name}`);
			};
			const action = output.recovery?.action;
			reasons.push(output.reason);
			check(output.success === false, 'success');
			check(
				typeof output.reason === 'string' &&
					![
						'PHASE_CLOSE_INTENT_FAILED',
						'PHASE_RECEIPT_CLOSE_PENDING',
					].includes(output.reason),
				'reason',
			);
			check(!badKind(output.recovery?.kind), 'recovery-kind');
			check(
				typeof action === 'string' &&
					action.trim() !== '' &&
					action !== 'phase_complete',
				'recovery-action',
			);
			check(!/;\s*retry phase_complete/i.test(output.message), 'retry-prose');
			check(planStatus === planStatusFor(boundary), 'plan-state');
		}
		if (reasons[0] === reasons[1]) failures.push('shared-reason');
		if (failures.length)
			throw new Error(`TARGET_4224_AC1: ${failures.join(',')}`);
	});

	for (const boundary of boundaries) {
		for (const code of ['store_unavailable', 'lock_timeout']) {
			it(`AC2: ${boundary} ${code} keeps retry recovery`, async () => {
				const { output, planStatus } = await run(
					boundary,
					async () =>
						({
							ok: false,
							code,
							detail: code,
							uncertainty: code,
						}) as unknown as Result,
				);
				if (
					output.success !== false ||
					output.recovery?.kind !== 'retry' ||
					output.recovery?.action !== 'phase_complete' ||
					planStatus !== planStatusFor(boundary)
				)
					throw new Error(`TARGET_4224_AC2: ${boundary}/${code}`);
			});
		}
		for (const guard of Object.keys(details) as Guard[]) {
			it(`AC3: ${boundary} ${guard} has non-retry recovery`, async () => {
				const { output } = await runGuard(boundary, guard);
				const kind = output.recovery?.kind;
				if (badKind(kind))
					throw new Error(
						`TARGET_4224_AC3: ${boundary}/${guard} recovery-kind=${kind}`,
					);
			});
		}
	}
});
