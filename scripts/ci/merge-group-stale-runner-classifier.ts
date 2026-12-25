#!/usr/bin/env bun
/**
 * Merge-group failure classifier for self-hosted runner incidents (issue #3487).
 *
 * When a self-hosted runner's local clone is stale, the merge-queue batch dies
 * at `actions/checkout` with `fatal: git upload-pack: not our ref <sha>`
 * before any test runs; the job list then shows the routed jobs failed, their
 * aggregate dependents failed by cascade, and downstream jobs skipped — while
 * every GitHub-hosted leg is green. Six re-enqueue cycles were burned on the
 * 2026-10-27 incident because nothing named this signature.
 *
 * The classifier is evidence-based, never log-blind: the `gh run view --json
 * jobs` payload carries per-job `steps[]`, and the CHECKOUT STEP's own
 * conclusion places a failure in the checkout phase or the work phase. A
 * real work-phase failure (Biome, type-check, a test, a coverage threshold)
 * can therefore never be excused as a runner problem, even when its log was
 * not fetched; missing evidence yields `unknown`, never a verdict.
 *
 * Job routing tables follow the security floor pinned by
 * tests/unit/scripts/ci/ci-self-hosted-routing.test.ts (issue #3404). On
 * merge_group, the macOS memory-recall-regression leg runs on the self-hosted
 * pool on every build.
 *
 * Where a failing job executed is decided by RUNNER PROVENANCE
 * (`runnerProvenance`): the runner labels accepted for that job when there
 * are any, otherwise the routing tables. Runner labels reach a job only
 * through `acceptRunnerEvidence`, which takes one REST job response and
 * keeps it only when it is bound to that job's own id and to the invoked run;
 * there is no public property through which a caller or a payload can supply
 * them. Two kinds of cell are SWITCH-CONDITIONAL: unit macOS shards 1-3 run on
 * the pool only while the repository variable UNIT_MAC_POOL is 'on', and the
 * coverage-shard cells run on the pool unless COVERAGE_HOSTED is 'on'; they are
 * GitHub-hosted otherwise. A variable's current value is not evidence of
 * where a past run executed, so a checkout death in one of those cells counts
 * as a pool death only when accepted labels carry `self-hosted`. Without them
 * it is unverified: never cleared by another job's death, never turned into a
 * pool repair instruction. The not-our-ref log literal is confirmation for a
 * job already known to be on the pool; log text is not runner identity, and a
 * log counts as a job's own only when fetched by that job's id (the REST job
 * logs endpoint — `gh run view --job --log` associates archive files by a
 * normalized job NAME) and that id denotes exactly one job in the run.
 * The ubuntu and windows memory-recall legs, unit macOS shards 4-10, the
 * ubuntu and windows unit legs, and every other job are always
 * GitHub-hosted.
 *
 * The aggregate whitelist is exact — `unit-passed` verifying the unit matrix
 * reports (`Check unit job result` / `Verify unit validation matrix
 * completeness`, ci.yml) is the only job whose failure can be a pure cascade.
 * Anything else failing after a successful checkout is a real failure.
 */

import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface JobStep {
	name: string;
	conclusion: string | null;
}

export interface JobSummary {
	name: string;
	databaseId: number;
	status: string;
	conclusion: string | null;
	steps?: JobStep[];
}

export type FailureVerdict = 'runner-stale-clone' | 'test-failure' | 'unknown';

export interface FailureClassification {
	verdict: FailureVerdict;
	reason: string;
}

/**
 * merge_group ci.yml jobs that run on the self-hosted pool on every merge-group
 * build (see the routing floor test). Their checkout deaths are attributable
 * to the pool by step evidence alone.
 */
export const SELF_HOSTED_ROUTED_BASE_NAMES: readonly string[] = [
	'memory-recall-regression',
];

/**
 * Jobs whose pool routing is conditional on a repository variable: ci.yml
 * routes macOS unit shards 1-3 to the pool only while UNIT_MAC_POOL is 'on',
 * and every coverage shard to the pool unless COVERAGE_HOSTED is 'on'.
 * They are deliberately absent from SELF_HOSTED_ROUTED_BASE_NAMES — a
 * variable's value now says nothing about where an earlier run executed.
 */
export const SWITCH_CONDITIONAL_BASE_NAMES: readonly string[] = [
	'coverage-shard',
	'unit',
];

/**
 * Highest macOS unit shard that ci.yml bounds onto the pool. Cross-pinned
 * against the unit router's `matrix.shard <= N` clause in the pins test.
 */
export const UNIT_MAC_POOL_MAX_SHARD = 3;

/**
 * Matrix OS labels of a routed base name whose legs stay GitHub-hosted: no
 * Windows runner is in the pool, and the self-hosted Linux hosts ran the
 * Linux unit shards past the job's time ceiling.
 */
const HOSTED_MATRIX_OSES: Readonly<Record<string, readonly string[]>> = {
	'memory-recall-regression': ['ubuntu-latest', 'windows-latest'],
	unit: ['ubuntu-latest', 'windows-latest'],
};

/**
 * True for a display name whose `(matrix-os, …)` suffix names a hosted leg of
 * its base job. A matrix cell reads `(macos-latest, 3)` and a plain matrix leg
 * `(windows-latest)`, so the OS label must be matched followed by `,` or `)` —
 * a bare `(windows-latest)` substring match silently misses every sharded
 * cell. Unit macOS cells above UNIT_MAC_POOL_MAX_SHARD are hosted as well.
 */
function isHostedMatrixLeg(base: string, name: string): boolean {
	const cell = /\(([a-z]+-latest)(?:, (\d+))?\)/.exec(name);
	if (!cell) return false;
	if ((HOSTED_MATRIX_OSES[base] ?? []).includes(cell[1])) return true;
	if (base !== 'unit' || cell[1] !== 'macos-latest') return false;
	return Number(cell[2]) > UNIT_MAC_POOL_MAX_SHARD;
}

/**
 * The only job whose failure can be a pure cascade: it verifies the unit
 * matrix reports produced by other jobs. The step names are exact literals
 * from ci.yml's unit-passed job — a name-pattern match would swallow real
 * work steps such as coverage's `Merge shard reports and enforce threshold`.
 */
export const AGGREGATE_JOB_NAMES: readonly string[] = ['unit-passed'];
export const AGGREGATE_CASCADE_STEPS: readonly string[] = [
	'Check unit job result',
	'Verify unit validation matrix completeness',
];

/** The runner-side checkout signature from the 2026-10-27 incident logs. */
export const STALE_RUNNER_SIGNATURE = /fatal: git upload-pack: not our ref [0-9a-f]{40}/;

/**
 * Strip C0/DEL control characters (including newlines and ANSI escapes) from
 * untrusted job names before they are echoed into machine-parsed reason
 * lines — a name containing a raw newline otherwise forges extra
 * verdict/reason lines in the CLI output.
 */
export function sanitizeJobName(name: string): string {
	return name.replace(/[\u0000-\u001f\u007f]/g, ' ');
}

/**
 * Coerce one untrusted `gh run view --json jobs` entry into a safe
 * JobSummary: a primitive entry, a missing string name, a non-numeric
 * databaseId, or a non-array steps list becomes an evidence-gap failure
 * entry (empty steps ⇒ evidenceGap) so every downstream layer classifies it
 * as `unknown` instead of throwing. Present-but-malformed step entries are
 * normalized field-by-field.
 *
 * A row is anything that is not a primitive — a function can carry
 * properties like any object, and its id must count like any other's. Every
 * field a copy carries is read exactly once and the copy is built field by
 * field from those reads; a row that degrades carries only a name and its
 * usable id, with empty steps, and reads nothing further. Nothing reaches the
 * copy through object spread: spread copies own enumerable properties only,
 * so an id that is non-enumerable or inherited would be dropped, and every
 * "exactly one job in the run has this id" check reads these copies. A row
 * that degrades keeps a usable job id for the same reason — it must not hide
 * that its id is another job's. The steps are copied by index into a private
 * array, up to a validated plain length; the row's own `map` or iterator is
 * never invoked. These guarantees hold for the snapshot a list presents —
 * the length it reports, once validated, and the values its index reads
 * return — which is all a JSON payload has: a list that reports a shorter
 * length than it holds, or whose index reads return other values than it
 * holds, is classified as what it presented.
 */
export function normalizeJobEntry(entry: unknown): JobSummary {
	const row =
		entry !== null && (typeof entry === 'object' || typeof entry === 'function')
			? (entry as Record<string, unknown>)
			: undefined;
	const name = row?.name;
	const databaseId = row?.databaseId;
	if (typeof name !== 'string' || typeof databaseId !== 'number') {
		return {
			name: '<malformed job entry>',
			databaseId: usableRowId(databaseId),
			status: 'completed',
			conclusion: 'failure',
			steps: [],
		};
	}
	const status = row?.status;
	const conclusion = row?.conclusion;
	const steps = row?.steps;
	const copy = (normalizedSteps: JobStep[] | undefined): JobSummary => ({
		name,
		databaseId,
		status: typeof status === 'string' ? status : 'completed',
		conclusion: typeof conclusion === 'string' ? conclusion : null,
		steps: normalizedSteps,
	});
	if (steps === undefined) return copy(undefined);
	if (!Array.isArray(steps)) return copy([]);
	const count = listLength(steps, MAX_STEPS);
	// A list whose reported length is not a plain bounded integer is not read.
	if (count === null) return copy([]);
	// Copied by index into a private array: the row's own `map` or iterator is
	// never invoked, so a row's own methods cannot present steps other than the
	// ones its index reads return.
	const normalizedSteps: JobStep[] = [];
	for (let index = 0; index < count; index++) {
		const step = steps[index];
		const stepName = step?.name;
		const stepConclusion = step?.conclusion;
		normalizedSteps.push({
			name: typeof stepName === 'string' ? stepName : '<malformed step>',
			conclusion: typeof stepConclusion === 'string' ? stepConclusion : null,
		});
	}
	return copy(normalizedSteps);
}

/** No run carries more job rows, and no job more steps, than this. */
const MAX_JOB_ROWS = 4096;
const MAX_STEPS = 4096;

/**
 * The length of a list that will be read by index: read once, and usable
 * only as a plain integer from 0 to `max`. Anything else — a string, an
 * object that coerces, a fraction, a negative or an oversized number — is
 * null, and a list whose length is null is not read at all. A length that
 * changes between reads, or that coerces to a different number on each
 * comparison, would end a loop early and hide the rows behind it, or make
 * the loop unbounded.
 */
function listLength(list: readonly unknown[], max: number): number | null {
	const length: unknown = list.length;
	return typeof length === 'number' &&
		Number.isSafeInteger(length) &&
		length >= 0 &&
		length <= max
		? length
		: null;
}

/**
 * The job id a degraded payload row still carries for the ambiguity
 * accounting: a usable number, or a string of digits naming one. Anything
 * else is no id (0), which no request can be made for.
 */
function usableRowId(id: unknown): number {
	const candidate = typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id;
	return isUsableJobId(candidate) ? candidate : 0;
}

const CHECKOUT_STEP_PREFIX = 'Run actions/checkout@';

/** @param name job display name, possibly with a ` (matrix-os)` suffix */
export function baseJobName(name: string): string {
	return (name.split(' (')[0] ?? name).trim();
}

/**
 * Routed-job test per the AC6 floor: base-name membership in the
 * UNCONDITIONAL pool set, minus the matrix legs that stay GitHub-hosted (the
 * windows memory-recall leg).
 */
export function isRoutedJob(name: string): boolean {
	const base = baseJobName(name);
	if (!SELF_HOSTED_ROUTED_BASE_NAMES.includes(base)) return false;
	return !isHostedMatrixLeg(base, name);
}

/**
 * True for a matrix cell whose switch decides whether it is on the pool: a
 * unit macOS cell up to UNIT_MAC_POOL_MAX_SHARD, or any coverage shard. Never
 * sufficient on its own for a pool attribution — see `runnerProvenance`.
 */
export function isSwitchConditionalPoolCell(name: string): boolean {
	const base = baseJobName(name);
	if (!SWITCH_CONDITIONAL_BASE_NAMES.includes(base)) return false;
	return !isHostedMatrixLeg(base, name);
}

/** Where a job executed, as far as the evidence at hand establishes it. */
export type RunnerProvenance = 'pool' | 'hosted' | 'unknown';

/**
 * Runner evidence accepted for one job of one run: the job id and the run id
 * it was accepted for, and the immutable copy of the labels that validation
 * itself read. It is held in a module-private WeakMap keyed by the exact job
 * object, so the only way evidence reaches a job is `acceptRunnerEvidence`:
 * nothing on the job can be inspected or copied to carry it to another
 * object, a spread copy of the job starts without it, and the entry dies with
 * the job. At the point of use it counts only for the run it names.
 */
interface AcceptedRunnerEvidence {
	readonly jobId: number;
	readonly runId: string;
	readonly labels: readonly string[];
}
const RUNNER_EVIDENCE = new WeakMap<object, AcceptedRunnerEvidence>();

/**
 * The classifier's own normalized list. Each entry is a normalized copy that
 * may keep the evidence of the job it was made from; only this module makes
 * such copies, nowhere else can an entry be written, and no copy is handed
 * back to the caller. The source array is read by index up to a length that
 * is read once and validated as a plain bounded integer — a list whose
 * reported length is anything else is not read at all — each slot exactly
 * once, so the entry that is normalized is the entry whose evidence the copy
 * keeps, and none of its methods (`map`, its iterator) is ever invoked, so a
 * caller's collection cannot intercept the copies.
 *
 * A copy keeps evidence only when a run id is given, and the evidence is
 * judged against that run where it is used. Without a run id — how the CLI
 * reads the raw payload — a copy keeps none at all: whatever may have been
 * attached to the raw objects, before or while they were read, stays with
 * them. The CLI then attaches evidence only to these private copies, through
 * its own validated request, and the classifier reads it back.
 */
function normalizedJobs(jobs: unknown, runId: string | undefined): JobSummary[] {
	if (!Array.isArray(jobs)) return [];
	const source = jobs as unknown[];
	const length = listLength(source, MAX_JOB_ROWS);
	// A list whose reported length is not a plain bounded integer is not read
	// at all: nothing from it can be requested for or placed anywhere.
	if (length === null) return [];
	const list: JobSummary[] = [];
	for (let index = 0; index < length; index++) {
		const entry = source[index];
		const copy = normalizeJobEntry(entry);
		if (runId !== undefined) {
			const evidence = RUNNER_EVIDENCE.get(entry as object);
			if (evidence !== undefined) RUNNER_EVIDENCE.set(copy, evidence);
		}
		list.push(copy);
	}
	return list;
}

/**
 * Runner provenance of a job. Accepted runner labels are the evidence: they
 * are the labels a job asked for and was assigned to, and only a pool
 * assignment carries `self-hosted`. Evidence counts for a job only for the
 * run `runId` names, only while that job still carries the id it was accepted
 * for, and only while no other job in the list shares that id — one job's
 * record cannot place two jobs, and one run's record cannot place a job in
 * another run. Without evidence, the ci.yml routing tables decide for jobs
 * that are unconditionally on the pool and for jobs that are always
 * GitHub-hosted. A switch-conditional cell without accepted labels is UNKNOWN:
 * the variable's current value says nothing about where a past run executed,
 * and its own log text is not runner identity.
 */
function provenanceOf(
	job: JobSummary,
	ambiguousId: boolean,
	runId: string | undefined,
): RunnerProvenance {
	const evidence = runId === undefined ? undefined : RUNNER_EVIDENCE.get(job);
	if (
		!ambiguousId &&
		evidence !== undefined &&
		evidence.runId === runId &&
		evidence.jobId === job.databaseId
	) {
		return evidence.labels.some((label) => label.toLowerCase() === 'self-hosted')
			? 'pool'
			: 'hosted';
	}
	if (isRoutedJob(job.name)) return 'pool';
	if (isSwitchConditionalPoolCell(job.name)) return 'unknown';
	return 'hosted';
}

/**
 * Runner provenance of one job on its own; see `provenanceOf` for the rule.
 * Evidence counts only for the run `runId` names; without it, none does.
 */
export function runnerProvenance(job: JobSummary, runId?: string): RunnerProvenance {
	return provenanceOf(job, false, runId);
}

/** No job carries more runner labels than this; a list that reports more is not read. */
const MAX_RUNNER_LABELS = 64;

/**
 * The labels of a usable list, or null: a non-empty array whose every index
 * is an own property holding a non-empty string. Validation applies to what
 * the list presents — its reported length and its indexed reads while it is
 * being read — not to anything a proxy may keep behind them. Each index is
 * read exactly once, by position, and that read is the copy, so what is
 * validated and what is kept are the same values, whatever the array's
 * iterator or accessors would return on another read. The reported length is
 * read once and must be an integer from 1 to MAX_RUNNER_LABELS before any
 * index is touched: a fractional one would end the loop early and hide the
 * tail, and an oversized one would make the loop unbounded.
 * `Array.prototype.every` is not used because it steps over holes: a hole is
 * refused here, whether it reads as `undefined` or as a value inherited from
 * a prototype.
 */
function readLabelList(labels: unknown): string[] | null {
	if (!Array.isArray(labels)) return null;
	const { length } = labels;
	if (!Number.isInteger(length) || length < 1 || length > MAX_RUNNER_LABELS) return null;
	const copy: string[] = [];
	for (let index = 0; index < length; index++) {
		if (!Object.hasOwn(labels, index)) return null;
		const label = labels[index];
		if (typeof label !== 'string' || label.length === 0) return null;
		copy.push(label);
	}
	return copy;
}

function logCarriesStaleCloneSignature(log: unknown): boolean {
	return typeof log === 'string' && STALE_RUNNER_SIGNATURE.test(log);
}

/**
 * True when a run id from a REST response denotes exactly the invoked run.
 * The invoked id is kept as the string it was given as: a run id above
 * JavaScript's safe-integer range cannot survive a trip through `Number`, so
 * a numeric `run_id` is accepted only when it is a safe integer that prints
 * back to the same digits. Anything else is not this run.
 */
function denotesSameRun(runIdFromResponse: unknown, invokedRunId: string): boolean {
	if (typeof runIdFromResponse === 'string') return runIdFromResponse === invokedRunId;
	if (typeof runIdFromResponse === 'number') {
		return Number.isSafeInteger(runIdFromResponse) && String(runIdFromResponse) === invokedRunId;
	}
	return false;
}

/** A job id a REST request can be made for. */
function isUsableJobId(jobId: unknown): jobId is number {
	return Number.isSafeInteger(jobId) && (jobId as number) > 0;
}

/**
 * The labels of a REST job response that is runner evidence for exactly this
 * job of exactly this run, or null: the job id must be usable, the record's
 * `id` must equal it, its `run_id` must denote the invoked run without
 * precision loss, and `labels` must be a usable list. Anything else — null,
 * a non-object, a record for another job or run, an absent, empty, sparse,
 * inherited, nested or mixed label list — is not evidence.
 */
function acceptedLabels(
	detail: unknown,
	jobId: number,
	invokedRunId: string,
): string[] | null {
	if (!isUsableJobId(jobId)) return null;
	if (detail === null || typeof detail !== 'object') return null;
	const record = detail as { id?: unknown; run_id?: unknown; labels?: unknown };
	if (record.id !== jobId || !denotesSameRun(record.run_id, invokedRunId)) return null;
	return readLabelList(record.labels);
}

/** True when a REST job response is runner evidence for exactly this job of exactly this run. */
export function isRunnerEvidenceFor(
	detail: unknown,
	jobId: number,
	invokedRunId: string,
): boolean {
	return acceptedLabels(detail, jobId, invokedRunId) !== null;
}

/**
 * The only way runner labels reach a job. Keeps, for that job object, the
 * labels validation read from a REST job response when, and only when, that
 * response is runner evidence for exactly this job of exactly this run;
 * returns whether it did. A job whose id is not usable never takes evidence.
 */
export function acceptRunnerEvidence(
	job: JobSummary,
	detail: unknown,
	invokedRunId: string,
): boolean {
	// The job's id is read once; the id validated against is the id stored, and
	// so is the run.
	const jobId = job.databaseId;
	const labels = acceptedLabels(detail, jobId, invokedRunId);
	if (labels === null) return false;
	RUNNER_EVIDENCE.set(
		job,
		Object.freeze({ jobId, runId: invokedRunId, labels: Object.freeze(labels) }),
	);
	return true;
}

function checkoutStepOf(job: JobSummary): JobStep | undefined {
	return (job.steps ?? []).find((step) => step.name.startsWith(CHECKOUT_STEP_PREFIX));
}

function failingStepsOf(job: JobSummary): JobStep[] {
	return (job.steps ?? []).filter((step) => step.conclusion === 'failure');
}

/** Job failed at its checkout step (the runner-side incident shape). */
export function checkoutFailed(job: JobSummary): boolean {
	if (job.conclusion !== 'failure') return false;
	const checkout = checkoutStepOf(job);
	return checkout?.conclusion === 'failure';
}

/**
 * Job failed in its work phase: checkout succeeded and a step OUTSIDE the
 * aggregate cascade whitelist failed. Coverage thresholds, lint, type-check
 * and test failures all land here — logs are not required.
 */
export function realWorkFailure(job: JobSummary): boolean {
	if (job.conclusion !== 'failure') return false;
	const checkout = checkoutStepOf(job);
	// Positive phase evidence: the checkout step must have SUCCEEDED. An
	// unknown checkout conclusion places the job in neither phase.
	if (!checkout || checkout.conclusion !== 'success') return false;
	return failingStepsOf(job).some((step) => !AGGREGATE_CASCADE_STEPS.includes(step.name));
}

/** unit-passed failing at only its whitelisted report-verification steps. */
export function cascadeAggregate(job: JobSummary): boolean {
	if (job.conclusion !== 'failure') return false;
	if (!AGGREGATE_JOB_NAMES.includes(baseJobName(job.name))) return false;
	const checkout = checkoutStepOf(job);
	// Positive phase evidence, as for a work-phase failure: the checkout step
	// must have SUCCEEDED. An unknown checkout conclusion is not a cascade.
	if (!checkout || checkout.conclusion !== 'success') return false;
	const failing = failingStepsOf(job);
	return failing.length > 0 && failing.every((step) => AGGREGATE_CASCADE_STEPS.includes(step.name));
}

/**
 * A failing job the payload cannot place in either phase (no steps, no
 * checkout step, or no failing step recorded). Evidence gaps never satisfy
 * any verdict.
 */
export function evidenceGap(job: JobSummary): boolean {
	if (job.conclusion !== 'failure') return false;
	const steps = job.steps ?? [];
	if (steps.length === 0) return true;
	if (!checkoutStepOf(job)) return true;
	return failingStepsOf(job).length === 0;
}

/**
 * Classify a merge-group run's failure from its job list and per-job logs.
 *
 * `jobLogs` holds log text by job id. The CLI fills it from the REST job
 * logs endpoint, which serves one job's log by its id; the key is the job's
 * identity, so a caller that fills it vouches for that binding.
 *
 * Rule 1 — `test-failure` wins: any real work-phase failure is reported as a
 * test failure, and coexisting checkout deaths are listed in the reason for
 * manual triage, split into pool (by runner provenance) and other; an infra
 * event never masks a real failure.
 * Rule 2 — `runner-stale-clone`: a failing job with POOL runner provenance
 * died at checkout, no failing job has an evidence gap, and every other
 * failing job is a recognized cascade aggregate. A checkout death whose
 * provenance is hosted or unknown is never explained by the stale-clone
 * story — it is unexplained, alone or beside a pool death — so it keeps the
 * verdict `unknown`. The not-our-ref log literal, when present for a pool
 * job, is quoted as confirmation only: log text is not runner identity, and
 * a log is read for a job only when its id denotes exactly one job in the
 * run.
 *
 * Every verdict's reason carries the same context: each leg that did not end
 * green is named with its provenance, and each unverified checkout death is
 * named — a run with no failing job included. "hosted legs green" is claimed
 * only when at least one hosted leg succeeded and none ended otherwise.
 *
 * Accepted runner evidence counts for a job only for the run `runId` names
 * and only while its id denotes exactly one job in this list: one job's
 * record cannot place two jobs on the pool, and one run's record cannot place
 * a job in another run. Without a run id no evidence counts.
 */
export function classifyMergeGroupFailure(
	jobs: JobSummary[],
	jobLogs: ReadonlyMap<number, string> = new Map(),
	runId?: string,
): FailureClassification {
	const list = normalizedJobs(jobs, runId);
	const names = (group: readonly JobSummary[]): string =>
		group.map((job) => sanitizeJobName(job.name)).join(', ');
	const idCounts = new Map<number, number>();
	for (const job of list) idCounts.set(job.databaseId, (idCounts.get(job.databaseId) ?? 0) + 1);
	const provenance = (job: JobSummary): RunnerProvenance =>
		provenanceOf(job, (idCounts.get(job.databaseId) ?? 0) > 1, runId);
	const skippedCount = list.filter((job) => job.conclusion === 'skipped').length;
	// Legs that ended on a non-success, non-skipped conclusion (cancelled,
	// timed_out, …) are not "green" — name them, whatever their provenance,
	// each as what the evidence says it is. A checkout death is named by its
	// own clause, and a cascade aggregate by its verdict.
	const notGreen = (job: JobSummary): boolean =>
		job.conclusion !== 'success' &&
		job.conclusion !== 'skipped' &&
		!checkoutFailed(job) &&
		!cascadeAggregate(job);
	const fmt = (job: JobSummary) =>
		`${sanitizeJobName(job.name)} (${sanitizeJobName(String(job.conclusion))})`;
	const notGreenNote = ([
		['hosted', 'hosted legs not green'],
		['unknown', 'runner unknown, not green'],
		['pool', 'pool legs not green'],
	] as const)
		.map(([kind, clause]) => {
			const legs = list.filter((job) => provenance(job) === kind && notGreen(job));
			return legs.length > 0 ? `; ${clause}: ${legs.map(fmt).join(', ')}` : '';
		})
		.join('');

	const failing = list.filter((job) => job.conclusion === 'failure');
	if (failing.length === 0) {
		return {
			verdict: 'unknown',
			reason: `no failures to classify${notGreenNote}`,
		};
	}
	const checkoutDeaths = failing.filter(checkoutFailed);
	const poolCheckoutDeaths = checkoutDeaths.filter((job) => provenance(job) === 'pool');
	const unverifiedCheckoutDeaths = checkoutDeaths.filter(
		(job) => provenance(job) === 'unknown',
	);
	const unverifiedNote =
		unverifiedCheckoutDeaths.length > 0
			? `; checkout death with unknown runner in ${names(unverifiedCheckoutDeaths)} — a repository variable decides whether such a cell is on the pool (unit macOS cells 1-3: only while UNIT_MAC_POOL is on; coverage shards: unless COVERAGE_HOSTED is on) and this run's runner labels were not available; confirm the runner of that cell in the run view before treating it as a pool incident`
			: '';
	// The context every verdict carries.
	const context = `${notGreenNote}${unverifiedNote}`;

	const workFailures = failing.filter(realWorkFailure);
	if (workFailures.length > 0) {
		const otherDeaths = checkoutDeaths.filter((job) => provenance(job) !== 'pool');
		const reason =
			checkoutDeaths.length > 0
				? `real work-phase failure in ${names(workFailures)} (routed checkout deaths also present: ${poolCheckoutDeaths.length > 0 ? names(poolCheckoutDeaths) : 'none'}; other checkout deaths: ${otherDeaths.length > 0 ? names(otherDeaths) : 'none'} — manual triage)`
				: `real work-phase failure in ${names(workFailures)}`;
		return { verdict: 'test-failure', reason: reason + context };
	}

	const gaps = failing.filter(evidenceGap);
	if (gaps.length > 0) {
		return {
			verdict: 'unknown',
			reason: `evidence gap: ${names(gaps)} failed without attributable step evidence; fetched logs, if any, were not consulted${context}`,
		};
	}

	// Any failing job whose failure the stale-clone story cannot explain is
	// UNEXPLAINED: only a checkout death with POOL runner provenance is
	// explained by a stale self-hosted clone. A checkout death on a hosted
	// runner is not (hosted runners fetch fresh), and neither is one whose
	// runner is unknown — a switch-conditional cell without accepted runner
	// labels — whether it fails alone or beside a pool death. Nor are real
	// work failures, nor anything beyond the recognized unit-passed cascade.
	// This closes three masks: a hosted job dying at checkout beside a pool
	// death, a pool job failing only at a whitelisted-named step, and a
	// switch-conditional cell being read as a pool incident without evidence of
	// its runner.
	const unexplained = failing.filter((job) => {
		if (checkoutFailed(job)) return provenance(job) !== 'pool';
		return !realWorkFailure(job) && !cascadeAggregate(job);
	});
	if (poolCheckoutDeaths.length === 0 || unexplained.length > 0) {
		const detail =
			unexplained.length > 0
				? `unexplained failure in ${names(unexplained)}`
				: 'no pool job failed at checkout';
		return { verdict: 'unknown', reason: detail + context };
	}

	// The not-our-ref literal confirms what runner provenance already
	// established; without it the pool checkout deaths are suspected, not
	// confirmed, and the reason says which of the two it is. Logs are read by
	// job id, and only for an id that denotes exactly one job in this run:
	// two jobs sharing an id cannot both own one log.
	const confirmations: string[] = [];
	const fetchedWithoutSignature: string[] = [];
	const notFetched: string[] = [];
	const ambiguous: string[] = [];
	for (const job of poolCheckoutDeaths) {
		const named = sanitizeJobName(job.name);
		if (list.some((other) => other !== job && other.databaseId === job.databaseId)) {
			if (!ambiguous.includes(named)) ambiguous.push(named);
			continue;
		}
		const log = isUsableJobId(job.databaseId) ? jobLogs.get(job.databaseId) : undefined;
		if (typeof log !== 'string' || log.trim().length === 0) {
			notFetched.push(named);
		} else if (logCarriesStaleCloneSignature(log)) {
			const match = log.match(STALE_RUNNER_SIGNATURE);
			confirmations.push(`${named}: ${match?.[0] ?? ''}`);
		} else {
			fetchedWithoutSignature.push(named);
		}
	}
	// Each clause is tied to the jobs it is true for: a job whose log was
	// had and matched, a job whose log was not had, a job whose log could not
	// be bound to it, and a job whose log was had and did not match. The last
	// is a suspected pool checkout failure, not a confirmed stale clone, and
	// the reason says so.
	const clauses: string[] = [];
	if (confirmations.length > 0) {
		clauses.push(`; confirmed by ${confirmations.join('; ')}`);
	}
	if (notFetched.length > 0) {
		clauses.push(
			`; no log signature fetched for ${notFetched.join(', ')} — step evidence only`,
		);
	}
	if (ambiguous.length > 0) {
		clauses.push(
			`; log identity ambiguous for ${ambiguous.join(', ')} (more than one job shares the id) — step evidence only`,
		);
	}
	if (fetchedWithoutSignature.length > 0) {
		clauses.push(
			`; log fetched for ${fetchedWithoutSignature.join(', ')} without the stale-clone signature — a suspected pool checkout failure, not a confirmed stale clone`,
		);
	}
	// "Green" is asserted only for legs that are green: a cancelled or timed-out
	// leg of any provenance is named instead, skipped jobs are counted rather
	// than claimed green, and with no hosted leg succeeded nothing is called
	// green at all.
	const hostedSuccesses = list.filter(
		(job) => provenance(job) === 'hosted' && job.conclusion === 'success',
	).length;
	const green =
		notGreenNote.length > 0
			? ''
			: hostedSuccesses > 0
				? `, hosted legs green modulo cascade${skippedCount > 0 ? ` and ${skippedCount} skipped job${skippedCount === 1 ? '' : 's'}` : ''}`
				: ', no hosted leg succeeded';
	return {
		verdict: 'runner-stale-clone',
		reason: `routed jobs failed at checkout (${names(poolCheckoutDeaths)}), ${skippedCount} downstream jobs skipped${green}${notGreenNote}${clauses.join('')}`,
	};
}

/** Injectable I/O surface: parsed-JSON calls, raw-log calls, output sinks. */
export interface ClassifierIo {
	ghJson: (args: string[]) => unknown;
	ghText: (args: string[]) => string;
	log: (line: string) => void;
	err: (line: string) => void;
}

const USAGE = 'usage: merge-group-stale-runner-classifier.ts --run <id>';

/** Injectable CLI. Returns the process exit code. */
export function runCli(argv: string[], io: ClassifierIo): number {
	let runId = '';
	const rest = [...(Array.isArray(argv) ? argv : [])];
	while (rest.length > 0) {
		const arg = rest.shift();
		if (arg === '--run') {
			runId = String(rest.shift() ?? '');
		} else {
			io.err(USAGE);
			return 1;
		}
	}
	if (!/^\d+$/.test(runId)) {
		io.err(USAGE);
		return 1;
	}

	let payload: unknown;
	let jobs: JobSummary[];
	try {
		payload = io.ghJson(['run', 'view', runId, '--json', 'jobs']);
		const raw = (payload as { jobs?: unknown } | null)?.jobs;
		if (!Array.isArray(raw)) {
			io.err('run view payload carried no jobs array');
			return 1;
		}
		// Shape-validate untrusted payload entries (see normalizeJobEntry):
		// degraded entries classify as `unknown`, never crash, never a wrong
		// verdict — and the log-fetch loop below needs a safe name/id. These
		// copies are the CLI's own and import no evidence: the payload's
		// objects are read once here and whatever is attached to them, before
		// or while they are read, stays with them.
		jobs = normalizedJobs(raw, undefined);
	} catch (error) {
		io.err(`gh call failed: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	}

	// A switch-conditional cell that did not end green needs runner evidence
	// before it can be attributed to the pool, or named with its runner. `gh run view --json jobs` carries no runner
	// fields, and runner evidence can reach a job only through
	// `acceptRunnerEvidence`. The REST job endpoint reports a job's runner
	// labels — the labels it asked for and was assigned to; the response is
	// accepted only when it is bound to the requested job AND to this run and
	// carries a usable list of labels. Anything else — a throw, a malformed
	// payload, another job's or another run's record, an empty, sparse or mixed
	// list — leaves the cell unverified, and the reason goes to stderr. A request
	// is made only for a job of unknown provenance that ended neither in success
	// nor skipped, and whose id is usable and denotes exactly one job in this run. The evidence lands on the CLI's own copy of that job, and
	// counts only for this run. The `{owner}`/`{repo}` placeholders are filled
	// by `gh` from the checkout the CLI runs in.
	const unplaced = jobs.filter(
		(job) =>
			// `gh` reports an empty conclusion for a job that has not ended.
			!!job.conclusion &&
			job.conclusion !== 'success' &&
			job.conclusion !== 'skipped' &&
			runnerProvenance(job, runId) === 'unknown',
	);
	for (const job of unplaced) {
		if (!isUsableJobId(job.databaseId)) continue;
		if (jobs.some((other) => other !== job && other.databaseId === job.databaseId)) continue;
		try {
			const detail = io.ghJson([
				'api',
				`repos/{owner}/{repo}/actions/jobs/${job.databaseId}`,
			]) as unknown;
			// The invoked run id stays the string it was given as.
			if (!acceptRunnerEvidence(job, detail, runId)) {
				io.err(`no usable runner labels for ${sanitizeJobName(job.name)}`);
			}
		} catch (error) {
			// No runner evidence for this cell: it stays unverified.
			const cause = error instanceof Error ? error.message : String(error);
			io.err(
				`runner lookup failed for ${sanitizeJobName(job.name)}: ${sanitizeJobName(cause).slice(0, 300)}`,
			);
		}
	}

	// A confirmatory log is fetched by job id from the REST job logs endpoint,
	// which serves exactly that job's log. (`gh run view --job --log` first
	// matches archive files by a normalized job name, so two distinct names
	// can collide.) Only where runner provenance already places the job on
	// the pool, and only for an id that denotes exactly one job in this run.
	const jobLogs = new Map<number, string>();
	for (const job of jobs) {
		if (job.conclusion !== 'failure' || runnerProvenance(job, runId) !== 'pool') continue;
		if (!isUsableJobId(job.databaseId)) continue;
		if (jobs.some((other) => other !== job && other.databaseId === job.databaseId)) continue;
		try {
			jobLogs.set(
				job.databaseId,
				io.ghText(['api', `repos/{owner}/{repo}/actions/jobs/${job.databaseId}/logs`]),
			);
		} catch {
			// Step evidence alone still classifies; the log is confirmatory.
		}
	}

	const result = classifyMergeGroupFailure(jobs, jobLogs, runId);
	io.log(`${result.verdict} run=${runId}`);
	io.log(`reason: ${result.reason}`);
	if (result.verdict === 'runner-stale-clone') {
		io.log(
			'guidance: runner-side — repair is out-of-band (see issue #3487); after repair, re-enqueue idempotently with gh pr merge --auto. Do NOT gh run rerun --failed an evicted batch.',
		);
	} else if (result.verdict === 'test-failure') {
		io.log('guidance: real failure — read the failing job log; do not treat this batch as runner-side.');
	} else {
		io.log(
			`guidance: unknown — the payload could not attribute the failure; inspect the run manually (gh run view ${runId} --log-failed).`,
		);
	}
	return 0;
}

/** Wires the real bounded `gh` adapter and propagates the exit code. */
export function main(io: Partial<ClassifierIo> = {}, argv: string[] = process.argv.slice(2)): void {
	const cwd = process.cwd();
	const ghJson = (args: string[]): unknown =>
		JSON.parse(
			execFileSync('gh', args, {
				cwd,
				encoding: 'utf8',
				maxBuffer: 16 * 1024 * 1024,
				timeout: 60_000,
				stdio: ['ignore', 'pipe', 'pipe'],
			}) as string,
		);
	const ghText = (args: string[]): string =>
		execFileSync('gh', args, {
			cwd,
			encoding: 'utf8',
			maxBuffer: 16 * 1024 * 1024,
			timeout: 60_000,
			stdio: ['ignore', 'pipe', 'pipe'],
		}) as string;
	const wired: ClassifierIo = {
		ghJson: io.ghJson ?? ghJson,
		ghText: io.ghText ?? ghText,
		log: io.log ?? ((line) => console.log(line)),
		err: io.err ?? ((line) => console.error(line)),
	};
	process.exitCode = runCli(argv, wired);
}

/**
 * Entry-URL comparison used by the Node fallback of `invokedAsMain`.
 * Exported for the entry-guard contract test (under Bun the boolean
 * `import.meta.main` branch decides and this helper never runs in-process).
 */
export function entryMatchesModuleUrl(entry: string, moduleUrl: string): boolean {
	const entryUrl = pathToFileURL(path.resolve(entry)).href;
	return process.platform === 'win32'
		? moduleUrl.toLowerCase() === entryUrl.toLowerCase()
		: moduleUrl === entryUrl;
}

/**
 * Main-entry guard: `import.meta.main` is Bun-only (undefined before Node
 * 22.18), so fall back to an entry-URL comparison — pattern adopted from
 * scripts/repro-2910-v2-host.mjs.
 */
export function invokedAsMain(): boolean {
	if (typeof import.meta.main === 'boolean') return import.meta.main;
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return entryMatchesModuleUrl(entry, import.meta.url);
	} catch {
		return false;
	}
}

if (invokedAsMain()) {
	main();
}
