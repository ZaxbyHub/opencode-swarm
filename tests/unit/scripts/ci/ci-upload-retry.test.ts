import { describe, expect, test } from 'bun:test';
import {
	evaluateIf,
	loadCiJobs,
	stepNamed,
	type WorkflowStep,
} from '../../../helpers/workflow-step';

/*
 * A transient artifact-service or DNS error must not fail a job whose tests
 * passed, and an upload that keeps failing must still fail it. Each required
 * upload may fail once; one retry, which may not fail, follows.
 */

const jobs = loadCiJobs();

/** [upload, retry, `if-no-files-found`] for each required artifact. */
const RETRIED = {
	unit: [
		[
			'Upload repository validation reports',
			'Retry repository validation upload',
			'error',
		],
		[
			'Upload native Bun identities',
			'Retry native Bun identities upload',
			'error',
		],
	],
	'coverage-shard': [
		[
			'Upload shard coverage report',
			'Retry shard coverage report upload',
			'ignore',
		],
	],
	integration: [
		[
			'Upload repository validation reports',
			'Retry repository validation upload',
			'error',
		],
		[
			'Upload native Bun identities',
			'Retry native Bun identities upload',
			'error',
		],
	],
	security: [
		[
			'Upload native Bun identities',
			'Retry native Bun identities upload',
			'error',
		],
	],
	'php-validation': [
		[
			'Upload native Bun identities',
			'Retry native Bun identities upload',
			'error',
		],
	],
	smoke: [
		[
			'Upload native Bun identities',
			'Retry native Bun identities upload',
			'error',
		],
	],
} as const;

/** Uploads that may fail for good: advisory, or downloaded by no job. */
const TOLERATED: Record<string, string> = {
	unit: 'Upload flake annotations',
	'coverage-shard': 'Upload coverage flake annotations',
	integration: 'Upload integration flake annotations',
	coverage: 'Upload coverage report',
};

const isUpload = (step: WorkflowStep): boolean =>
	step.uses?.startsWith('actions/upload-artifact@') ?? false;

/** Values for every name the job's upload conditions read. */
function values(
	outcomes: Record<string, string>,
	release = 'false',
): Record<string, string> {
	const names: Record<string, string> = {
		'needs.detect-release.outputs.is-release': release,
		'needs.detect-release.outputs.docs-only': 'false',
		'github.event_name': 'merge_group',
	};
	for (const [id, outcome] of Object.entries(outcomes)) {
		names[`steps.${id}.outcome`] = outcome;
	}
	return names;
}

for (const [jobName, pairs] of Object.entries(RETRIED)) {
	describe(`${jobName} artifact upload retry`, () => {
		const job = jobs[jobName];
		const firsts = pairs.map(([name]) => stepNamed(job, name));
		const wait = stepNamed(job, 'Wait before retrying uploads');
		const allSucceeded = Object.fromEntries(
			firsts.map((step) => [step.id as string, 'success']),
		);

		test('each retry repeats its upload and fails the job when it fails', () => {
			for (const [name, retryName, noFiles] of pairs) {
				const first = stepNamed(job, name);
				const retry = stepNamed(job, retryName);
				expect(first.id).toBeDefined();
				expect(first['continue-on-error']).toBe(true);
				// Literal, so both attempts cannot be weakened together.
				expect(first.with?.['if-no-files-found']).toBe(noFiles);
				expect(retry.with?.['if-no-files-found']).toBe(noFiles);
				expect(retry['continue-on-error']).toBeUndefined();
				expect(retry.uses).toBe(first.uses as string);
				expect(retry.with).toEqual({ ...first.with, overwrite: true });
				expect(retry.if).toBe(
					`${first.if} && steps.${first.id}.outcome == 'failure'`,
				);
				expect(job.steps.indexOf(retry)).toBeGreaterThan(
					job.steps.indexOf(wait),
				);
			}
			for (const first of firsts) {
				expect(job.steps.indexOf(first)).toBeLessThan(job.steps.indexOf(wait));
			}
		});

		test('the wait and only the matching retry run after a failed upload', () => {
			expect(wait.run).toBe('sleep 30');
			// The job may already have failed on its tests.
			for (const failed of [false, true]) {
				expect(
					evaluateIf(wait.if, { failed, values: values(allSucceeded) }),
				).toBe(false);
				for (const [name] of pairs) {
					const id = stepNamed(job, name).id as string;
					const state = {
						failed,
						values: values({ ...allSucceeded, [id]: 'failure' }),
					};
					expect(evaluateIf(wait.if, state)).toBe(true);
					for (const [otherName, retryName] of pairs) {
						expect(evaluateIf(stepNamed(job, retryName).if, state)).toBe(
							otherName === name,
						);
					}
				}
			}
		});

		test('nothing is retried on a release run', () => {
			const state = {
				values: values(
					Object.fromEntries(
						firsts.map((step) => [step.id as string, 'skipped']),
					),
					'true',
				),
			};
			for (const step of [
				wait,
				...pairs.map(([, retryName]) => stepNamed(job, retryName)),
			]) {
				expect(evaluateIf(step.if, state)).toBe(false);
			}
		});
	});
}

describe('every ci.yml artifact upload', () => {
	test('is retried, is a retry, or is a listed tolerated upload', () => {
		for (const [jobName, job] of Object.entries(jobs)) {
			const pairs: readonly (readonly string[])[] =
				RETRIED[jobName as keyof typeof RETRIED] ?? [];
			const uploads = (job.steps ?? []).filter(isUpload);
			const tolerated = uploads
				.filter((step) => step['continue-on-error'] !== undefined)
				.map((step) => step.name ?? '');
			const expected = [
				...pairs.map(([name]) => name),
				...(TOLERATED[jobName] ? [TOLERATED[jobName]] : []),
			];
			expect([jobName, tolerated.sort()]).toEqual([jobName, expected.sort()]);
			const strict = uploads
				.filter((step) => step['continue-on-error'] === undefined)
				.map((step) => step.name ?? '');
			expect([jobName, strict]).toEqual([
				jobName,
				pairs.map(([, retry]) => retry),
			]);
		}
	});

	test('a smoke upload that fails twice stops the job before later steps', () => {
		const steps = jobs.smoke.steps;
		const at = steps.indexOf(
			stepNamed(jobs.smoke, 'Upload native Bun identities'),
		);
		// Wait and retry come directly after the upload: the Bun evidence
		// collector requires the upload before the packed checkout.
		expect(steps.slice(at + 1, at + 3).map((step) => step.name)).toEqual([
			'Wait before retrying uploads',
			'Retry native Bun identities upload',
		]);
		const next = steps[at + 3];
		const state = { values: values({}) };
		// A tolerated failure leaves success() true; a failed retry does not.
		expect(evaluateIf(next.if, state)).toBe(true);
		expect(evaluateIf(next.if, { ...state, failed: true })).toBe(false);
	});

	test('coverage-report may fail because no ci.yml job downloads it', () => {
		const downloads = Object.values(jobs)
			.flatMap((job) => job.steps ?? [])
			.filter((step) => step.uses?.startsWith('actions/download-artifact@'));
		expect(downloads.map((step) => step.with?.pattern)).toEqual([
			'repository-validation-unit-*',
			'coverage-shard-*',
		]);
	});
});
