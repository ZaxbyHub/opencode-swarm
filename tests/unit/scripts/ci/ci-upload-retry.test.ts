import { describe, expect, test } from 'bun:test';
import {
	evaluateIf,
	loadCiJobs,
	stepNamed,
	type WorkflowStep,
} from '../../../helpers/workflow-step';

/*
 * A transient artifact-service or DNS error must not fail a job whose tests
 * passed, and an upload that keeps failing must still fail it. Each upload in
 * these jobs may fail once; one retry, which may not fail, follows.
 */

const jobs = loadCiJobs();

const RETRIED = {
	unit: [
		['Upload flake annotations', 'Retry flake annotations upload'],
		[
			'Upload repository validation reports',
			'Retry repository validation upload',
		],
		['Upload native Bun identities', 'Retry native Bun identities upload'],
	],
	'coverage-shard': [
		['Upload shard coverage report', 'Retry shard coverage report upload'],
		[
			'Upload coverage flake annotations',
			'Retry coverage flake annotations upload',
		],
	],
} as const;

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

		test('only the retried uploads may fail', () => {
			const tolerated = job.steps.filter(
				(step) => isUpload(step) && step['continue-on-error'] !== undefined,
			);
			expect(tolerated).toEqual(firsts);
			expect(job.steps.filter(isUpload)).toHaveLength(pairs.length * 2);
		});

		test('each retry repeats its upload and fails the job when it fails', () => {
			for (const [name, retryName] of pairs) {
				const first = stepNamed(job, name);
				const retry = stepNamed(job, retryName);
				expect(first.id).toBeDefined();
				expect(first['continue-on-error']).toBe(true);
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

describe('coverage-report upload', () => {
	test('may fail because no ci.yml job downloads it', () => {
		const upload = stepNamed(jobs.coverage, 'Upload coverage report');
		expect(upload['continue-on-error']).toBe(true);
		const downloads = Object.values(jobs)
			.flatMap((job) => job.steps)
			.filter((step) => step.uses?.startsWith('actions/download-artifact@'));
		expect(downloads.map((step) => step.with?.pattern)).toEqual([
			'repository-validation-unit-*',
			'coverage-shard-*',
		]);
	});
});
