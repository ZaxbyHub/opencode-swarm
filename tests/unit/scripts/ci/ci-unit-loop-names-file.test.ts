import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { safeRmRecursive } from '../../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../../helpers/tmpdir';
import {
	loadCiJobs,
	runStepScript,
	stepNamed,
} from '../../../helpers/workflow-step';

/*
 * The unit loop sends the output of each attempt to a file, so a cell that
 * hangs shows nothing. The step log must name the file BEFORE each attempt
 * starts. The stub `bun` records what the log held when it was started.
 */

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

describe('unit loop log', () => {
	test('each attempt is named in the log before its process starts', () => {
		const root = canonicalMkdtemp('unit-loop-log-');
		roots.push(root);
		const cwd = path.join(root, 'work');
		const stubDir = path.join(root, 'stub');
		const clean = 'tests/unit/clean.test.ts';
		const broken = 'tests/unit/broken.test.ts';
		fs.mkdirSync(path.join(cwd, 'tests/unit'), { recursive: true });
		fs.mkdirSync(stubDir);
		fs.writeFileSync(path.join(cwd, clean), '');
		fs.writeFileSync(path.join(cwd, broken), '');
		fs.writeFileSync(
			path.join(root, 'shard-tests.txt'),
			`${clean}\n${broken}\n`,
		);
		fs.writeFileSync(
			path.join(stubDir, 'bun'),
			[
				'#!/usr/bin/env bash',
				'case "$1" in *verify-repository-validation-reports.ts) exit 0 ;; esac',
				'last=""; while IFS= read -r line; do last="$line"; done < "$RUNNER_TEMP/step.log"',
				'for file in "$@"; do :; done',
				'echo "$file <- $last" >> "$RUNNER_TEMP/seen"',
				'case "$file" in *broken*) exit 1 ;; esac',
			].join('\n'),
			{ mode: 0o755 },
		);
		const step = stepNamed(loadCiJobs().unit, 'Run unit tests');
		const run = runStepScript(
			`exec > "$RUNNER_TEMP/step.log"\n${step.run ?? ''}`,
			{
				cwd,
				scratch: root,
				stubDir,
				env: { SHARD: '1', UNIT_OS: 'ubuntu-latest' },
			},
		);
		expect(run.status).toBe(1);
		expect(
			fs.readFileSync(path.join(root, 'seen'), 'utf8').trimEnd().split('\n'),
		).toEqual([
			`${clean} <- Running: ${clean}`,
			`${broken} <- Running: ${broken}`,
			`${broken} <- Running (retry 1/2): ${broken}`,
			`${broken} <- Running (retry 2/2): ${broken}`,
		]);
	});
});
