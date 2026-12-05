#!/usr/bin/env bun
/**
 * Compatibility entry point for the historical `test:unit:ci` command.
 *
 * The repository-validation module owns discovery, process execution, terminal
 * statuses, bounds, and report semantics. This caller only retains the old
 * positional-file, quarantine, and bounded-retry behavior used by local users.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import {
	buildSurfaceItems,
	DEFAULT_MAX_OUTPUT_BYTES,
	DEFAULT_PER_ITEM_TIMEOUT_MS,
	DEFAULT_SUITE_TIMEOUT_MS,
	DEFAULT_TEST_TIMEOUT_MS,
	exitCodeForValidationStatus,
	redactAndBound,
	validateRepository,
	type ValidationReport,
} from './repository-validation';

const MAX_RETRIES = 2;

function repoRelative(filePath: string): string {
	return filePath.split(path.sep).join('/');
}

function normalizeRequestedTest(filePath: string, root: string): string {
	return repoRelative(path.relative(root, path.resolve(root, filePath)));
}

function readQuarantineFile(filePath: string): string[] {
	if (!fs.existsSync(filePath)) return [];
	return fs
		.readFileSync(filePath, 'utf8')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith('#'))
		.map((line) => line.replace(/\\/g, '/'));
}

function currentPlatformQuarantineFile(): string | null {
	if (process.platform === 'darwin') return 'scripts/ci/quarantined-tests-macos.txt';
	if (process.platform === 'win32') return 'scripts/ci/quarantined-tests-windows.txt';
	return null;
}

function collectQuarantinedTests(root: string): Set<string> {
	const files = ['scripts/ci/quarantined-tests.txt'];
	const platformFile = currentPlatformQuarantineFile();
	if (platformFile) files.push(platformFile);
	return new Set(files.flatMap((filePath) => readQuarantineFile(path.join(root, filePath))));
}

function collectAllTestFiles(root: string): string[] {
	// The shared authority owns the expanded CI unit roots and deterministic
	// discovery. Keep only test items here; surface command items are not part
	// of this historical compatibility entry point.
	return buildSurfaceItems({ root, surfaces: ['unit'] })
		.filter((item) => item.kind === 'test')
		.map((item) => repoRelative(path.relative(root, item.file)))
		.sort();
}

async function runOneTest(root: string, filePath: string): Promise<ValidationReport> {
	return validateRepository({
		root,
		mode: 'full',
		surfaces: ['unit'],
		testFiles: [filePath],
		testTimeoutMs: DEFAULT_TEST_TIMEOUT_MS,
		perItemTimeoutMs: DEFAULT_PER_ITEM_TIMEOUT_MS,
		suiteTimeoutMs: DEFAULT_SUITE_TIMEOUT_MS,
		maxOutputBytes: DEFAULT_MAX_OUTPUT_BYTES,
	});
}

type UnitReport = Pick<ValidationReport, 'status'> & {
	results: Pick<ValidationReport['results'][number], 'stdout' | 'stderr' | 'reason' | 'durationMs' | 'status'>[];
};

function reportOutput(report: UnitReport, sanitizeReason = false): string {
	return report.results
		.flatMap((result) => [result.stdout, result.stderr, sanitizeReason ? redactAndBound(result.reason) : result.reason])
		.filter(Boolean)
		.join('\n');
}

export async function runUnitGate(
	root: string,
	args: readonly string[],
	runTest: (root: string, filePath: string) => Promise<UnitReport> = runOneTest,
	logger: Pick<Console, 'log' | 'warn' | 'error'> = console,
): Promise<number> {
	const quarantined = collectQuarantinedTests(root);
	const requestedTests = args.map((filePath) => normalizeRequestedTest(filePath, root));
	const allTests = requestedTests.length > 0 ? requestedTests.sort() : collectAllTestFiles(root);
	const gatedTests = allTests.filter((filePath) => !quarantined.has(filePath));

	if (gatedTests.length === 0) {
		logger.error('No unit test files found after quarantine filtering.');
		return 1;
	}

	logger.log(`Running ${gatedTests.length} unit test file(s) individually (${quarantined.size} quarantined).`);
	let failed = false;
	for (const filePath of gatedTests) {
		let report = await runTest(root, filePath);
		let attempt = 0;
		while (exitCodeForValidationStatus(report.status) !== 0 && attempt < MAX_RETRIES) {
			attempt++;
			logger.warn(`Attempt ${attempt} failed, retrying (${attempt}/${MAX_RETRIES}): ${filePath}`);
			// Keep captured diagnostics and the retry result ordered on stdout.
			const output = reportOutput(report, true);
			if (output) logger.log(output);
			report = await runTest(root, filePath);
			if (exitCodeForValidationStatus(report.status) === 0) logger.log(`Passed on retry ${attempt} (flaky): ${filePath}`);
		}
		if (exitCodeForValidationStatus(report.status) !== 0) {
			failed = true;
			logger.error(`FAILED: ${filePath}`);
			const output = reportOutput(report);
			if (output) logger.error(output);
		} else {
			for (const result of report.results) {
				if (result.durationMs !== undefined) logger.log(`[TIMING] ${JSON.stringify({ file: filePath, durationMs: result.durationMs, status: result.status })}`);
			}
		}
	}
	return failed ? 1 : 0;
}

if (import.meta.main) {
	runUnitGate(process.cwd(), process.argv.slice(2)).then(
		(exitCode) => process.exit(exitCode),
		(error: unknown) => {
			console.error(error instanceof Error ? error.message : String(error));
			process.exit(1);
		},
	);
}
