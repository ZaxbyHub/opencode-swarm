import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';
import {
	loadCiJobs,
	runStepScript,
	type StepRun,
	stepNamed,
} from '../../../helpers/workflow-step';

/*
 * What the CI jobs leave behind when a test file fails and then passes on
 * retry. The real step scripts run with a stub `bun` that fails a file a set
 * number of times. The annotation text is hashed by report-flake-incidents.mjs
 * and must not change.
 */

const jobs = loadCiJobs();

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

/**
 * Run a test loop over `files` (path to number of failing attempts). The stub
 * counts attempts per file; the report verifier call always succeeds.
 */
function runLoop(
	job: 'unit' | 'integration',
	stepName: string,
	files: Record<string, number>,
	env: Record<string, string> = {},
): StepRun & { cwd: string } {
	const root = canonicalMkdtemp('retry-evidence-');
	roots.push(root);
	const cwd = path.join(root, 'work');
	const stubDir = path.join(root, 'stub');
	fs.mkdirSync(path.join(cwd, 'scripts/ci'), { recursive: true });
	fs.mkdirSync(stubDir);
	fs.writeFileSync(
		path.join(cwd, 'scripts/ci/quarantined-integration-tests.txt'),
		'',
	);
	for (const [file, failures] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
		fs.writeFileSync(path.join(cwd, file), `${failures}\n`);
	}
	fs.writeFileSync(
		path.join(root, 'shard-tests.txt'),
		`${Object.keys(files).join('\n')}\n`,
	);
	fs.writeFileSync(
		path.join(stubDir, 'bun'),
		[
			'#!/usr/bin/env bash',
			'case "$1" in *verify-repository-validation-reports.ts) exit 0 ;; esac',
			'for file in "$@"; do :; done',
			'read -r failures < "$file"',
			'count="$RUNNER_TEMP/count-${file##*/}"',
			'echo x >> "$count"',
			'attempts=0; while read -r _; do attempts=$((attempts + 1)); done < "$count"',
			'[ "$attempts" -gt "$failures" ]',
		].join('\n'),
		{ mode: 0o755 },
	);
	const run = runStepScript(stepNamed(jobs[job], stepName).run ?? '', {
		cwd,
		scratch: root,
		stubDir,
		env,
	});
	return { ...run, cwd };
}

const expand = (text: unknown, os: string, shard: number): string =>
	String(text)
		.replaceAll('${{ matrix.os }}', os)
		.replaceAll('${{ matrix.shard }}', String(shard));

describe('unit flake annotations', () => {
	test('every cell has its own file and artifact, under the prefix the detector reads', () => {
		const upload = stepNamed(jobs.unit, 'Upload flake annotations');
		const names = new Set<string>();
		const files = new Set<string>();
		for (const os of ['ubuntu-latest', 'macos-latest', 'windows-latest']) {
			for (let shard = 1; shard <= 10; shard += 1) {
				names.add(expand(upload.with?.name, os, shard));
				files.add(expand(upload.with?.path, os, shard));
			}
		}
		expect(names.size).toBe(30);
		expect(files.size).toBe(30);
		for (const name of [...names, ...files]) {
			expect(name).toStartWith('flake-annotations-');
			expect(name).not.toContain('*');
		}
	});

	test('the step writes the file that the upload names, with the text unchanged', () => {
		const step = stepNamed(jobs.unit, 'Run unit tests');
		const upload = stepNamed(jobs.unit, 'Upload flake annotations');
		const run = runLoop(
			'unit',
			'Run unit tests',
			{
				'tests/unit/clean.test.ts': 0,
				'tests/unit/flaky.test.ts': 1,
				'tests/unit/broken.test.ts': 3,
			},
			Object.fromEntries(
				Object.entries(step.env ?? {}).map(([key, value]) => [
					key,
					expand(value, 'windows-latest', 7),
				]),
			),
		);
		expect(run.status).toBe(1);
		const file = expand(upload.with?.path, 'windows-latest', 7);
		expect(fs.readFileSync(path.join(run.cwd, file), 'utf8')).toBe(
			'::notice file=tests/unit/flaky.test.ts::Passed on retry 1 (flaky): tests/unit/flaky.test.ts\n' +
				'::error file=tests/unit/broken.test.ts::FAILED: tests/unit/broken.test.ts\n',
		);
	});
});

describe('integration retry-passes', () => {
	const FILE = 'flake-annotations-integration.txt';

	test('a retry-pass is written to the file and leaves the job green', () => {
		const run = runLoop('integration', 'Integration tests', {
			'tests/integration/clean.test.ts': 0,
			'tests/integration/flaky.test.ts': 2,
		});
		expect(run.status).toBe(0);
		const notice =
			'::notice file=tests/integration/flaky.test.ts::Passed on retry 2 (flaky): tests/integration/flaky.test.ts\n';
		expect(run.stdout).toContain(notice);
		expect(fs.readFileSync(path.join(run.cwd, FILE), 'utf8')).toBe(notice);
	});

	test('a hard failure still fails the job and is not listed as a retry-pass', () => {
		const run = runLoop('integration', 'Integration tests', {
			'tests/integration/broken.test.ts': 3,
		});
		expect(run.status).toBe(1);
		expect(fs.readFileSync(path.join(run.cwd, FILE), 'utf8')).toBe('');
	});

	test('the file is uploaded always, under the conditions of the tests', () => {
		const upload = stepNamed(
			jobs.integration,
			'Upload integration flake annotations',
		);
		const tests = stepNamed(jobs.integration, 'Integration tests');
		expect(upload.if).toBe(`always() && ${tests.if}`);
		// `integration` is a required check; this evidence is advisory.
		expect(upload['continue-on-error']).toBe(true);
		expect(upload.with).toEqual({
			name: 'flake-annotations-integration',
			path: FILE,
			'if-no-files-found': 'ignore',
		});
	});
});
