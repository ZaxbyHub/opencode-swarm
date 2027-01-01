import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { extractPhaseLabelFromPlan } from '../../src/hooks/extractors.js';
import {
	_internals,
	type RepairKnowledgeReceiptLedgerInput,
	repairKnowledgeReceiptLedger,
} from '../../src/hooks/knowledge-receipt-ledger.js';
import { _internals as quarantine } from '../../src/hooks/knowledge-receipt-quarantine.js';
import { savePlan, updateTaskStatus } from '../../src/plan/manager.js';
import { executePhaseComplete } from '../../src/tools/phase-complete.js';
import {
	createConfig,
	writeGateEvidence,
	writeRetroBundle,
} from '../unit/tools/_phase-complete-test-helpers.js';
import {
	JOURNAL,
	receiptFile,
	receiptProject,
	show,
} from './receipt-ledger-4328.js';

export const INDEX = 'knowledge-receipts-v2-quarantine.json';
/** The label of phase 1 of `phaseProject` while its task is in progress. */
export const PHASE = 'Phase 1: Receipts [IN PROGRESS]';
/** The label that phase_complete uses for it after that. */
export const DONE = 'Phase 1: Receipts [COMPLETE]';
const quarantineDefaults = { ...quarantine };

/** Call after `resetReceiptFixture`. */
export function resetQuarantineSeams(): void {
	Object.assign(quarantine, quarantineDefaults);
}

export const sha256 = (bytes: Buffer): string =>
	createHash('sha256').update(bytes).digest('hex');

export const captureName = (bytes: Buffer): string =>
	`knowledge-receipts-v2-quarantine.${sha256(bytes)}.jsonl`;

export const readJournal = (directory: string): Buffer =>
	fs.readFileSync(receiptFile(directory, JOURNAL));

export const journalSize = (directory: string): number =>
	fs.statSync(receiptFile(directory, JOURNAL)).size;

/** Name and exact content of every receipt file except the derived snapshot. */
export function receiptFiles(directory: string): Record<string, string> {
	const swarm = path.join(directory, '.swarm');
	return Object.fromEntries(
		fs
			.readdirSync(swarm)
			.filter(
				(name) =>
					name.startsWith('knowledge-receipts-v2') &&
					!name.includes('.snapshot.') &&
					!name.endsWith('.lock'),
			)
			.sort()
			.map((name) => [name, sha256(fs.readFileSync(path.join(swarm, name)))]),
	);
}

export const repair = (
	directory: string,
	input: Partial<RepairKnowledgeReceiptLedgerInput> = {},
) =>
	repairKnowledgeReceiptLedger(directory, {
		phase: PHASE,
		session_id: 'architect',
		reason: 'recover the receipt journal',
		...input,
	});

/** The text of a refused call. */
export function refusal(result: { ok: boolean; detail?: string }): string {
	if (result.ok) throw new Error('expected a refusal');
	return result.detail ?? '';
}

/**
 * Write a journal above 4 MiB, one record per line: two cutover records, five
 * critical receipts and three plain ones.
 */
export async function largeJournal(directory: string): Promise<void> {
	const { journalHighBytes } = _internals;
	_internals.journalHighBytes = Number.POSITIVE_INFINITY;
	for (let index = 0; index < 8; index++) {
		await show(directory, {
			trace_id: `large-${index}`,
			phase: PHASE,
			agent: 'x'.repeat(600_000),
			entries: [{ entry_id: `entry-${index}`, critical: index < 5 }],
		});
	}
	_internals.journalHighBytes = journalHighBytes;
}

/** Write a plan as it is after its only task ended: the phase is complete. */
export function writePlan(directory: string, title: string, phase = 1): void {
	fs.writeFileSync(
		receiptFile(directory, 'plan.json'),
		JSON.stringify({
			title,
			swarm: 'default',
			schema_version: '1.0.0',
			current_phase: phase,
			phases: [
				{
					id: phase,
					name: 'Receipts',
					status: 'complete',
					tasks: [
						{
							id: `${phase}.1`,
							phase,
							status: 'completed',
							size: 'small',
							description: 'Finished work',
							depends: [],
							files_touched: [],
						},
					],
				},
			],
		}),
	);
}

/** Let the real writer store the plan, with the task of phase 1 in progress. */
export async function startPlan(directory: string): Promise<void> {
	const file = receiptFile(directory, 'plan.json');
	const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
	plan.phases[0].status = 'in_progress';
	plan.phases[0].tasks[0].status = 'in_progress';
	fs.rmSync(file);
	await savePlan(directory, plan);
}

/** End the task of phase 1 and return the label that the phase has then. */
export async function finishTask(directory: string): Promise<string | null> {
	const plan = await updateTaskStatus(directory, '1.1', 'completed');
	return extractPhaseLabelFromPlan(plan, 1);
}

/** A project in which phase_complete can close phase 1. */
export function phaseProject(prefix: string): string {
	const directory = receiptProject(prefix);
	fs.mkdirSync(path.join(directory, '.opencode'));
	fs.mkdirSync(path.join(directory, '.swarm'));
	fs.writeFileSync(
		path.join(directory, '.opencode', 'opencode-swarm.json'),
		createConfig(),
	);
	writePlan(directory, 'Receipt plan');
	writeRetroBundle(directory, 1);
	writeGateEvidence(directory, 1);
	return directory;
}

/** Close a phase through the real phase_complete tool. */
export async function completePhase(
	directory: string,
	sessionID: string,
	phase = 1,
): Promise<Record<string, unknown>> {
	return JSON.parse(
		await executePhaseComplete(
			{ phase, sessionID, callerAgent: 'architect' },
			directory,
			directory,
		),
	);
}

/** Damage the 1-based line without a change to its length. */
export function corruptLine(directory: string, line: number): void {
	const raw = readJournal(directory);
	let start = 0;
	for (let index = 1; index < line; index++) {
		start = raw.indexOf(0x0a, start) + 1;
	}
	raw[start] = 0x23;
	fs.writeFileSync(receiptFile(directory, JOURNAL), raw);
}

/** Fail the first ledger write to a file whose name matches. */
export function failLedgerWriteOnce(match: RegExp, error: Error): void {
	const original = _internals.atomicWriteFsynced;
	let failed = false;
	_internals.atomicWriteFsynced = async (filePath, content) => {
		if (!failed && match.test(path.basename(filePath))) {
			failed = true;
			throw error;
		}
		return original(filePath, content);
	};
}
