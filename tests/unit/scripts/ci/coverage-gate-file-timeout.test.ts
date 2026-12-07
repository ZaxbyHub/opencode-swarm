import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Kept out of ci-yml-integration.test.ts, which is over the FR-006 500-line
// cap and may not grow.
const COVERAGE_GATE_SCRIPT_PATH = join(
	import.meta.dir,
	'../../../../scripts/ci/run-coverage-gate.sh',
);

describe('run-coverage-gate.sh per-attempt wall clock', () => {
	// Normalize CRLF so the loop-body slice is stable across checkouts.
	const coverageGateScript = readFileSync(
		COVERAGE_GATE_SCRIPT_PATH,
		'utf8',
	).replace(/\r\n/g, '\n');

	test('coverage helper bounds each attempt with a process wall clock inside the retry loop', () => {
		// bun --timeout bounds individual tests, not the process. A file that
		// hangs outside a test ran until the 60-minute job ceiling and evicted
		// the PR from the merge queue (plan-sync-worker.test.ts on PRs #4044,
		// #4061, #4078). The timeout wrapper turns that hang into a retried
		// failed attempt.
		const m = coverageGateScript.match(/\ncoverage_file_timeout_s=(\d+)\n/);
		expect(m).not.toBeNull();
		const seconds = Number(m?.[1]);
		expect(seconds).toBeGreaterThanOrEqual(120);
		// Three hung attempts (each up to seconds + the 10 s kill grace) must
		// stay a bounded fraction of the 60-minute job.
		expect((seconds + 10) * 3).toBeLessThanOrEqual(20 * 60);
		const whileStart = coverageGateScript.indexOf('while true; do');
		expect(whileStart).toBeGreaterThan(-1);
		const doneIdx = coverageGateScript.indexOf('\n\tdone\n', whileStart);
		expect(doneIdx).toBeGreaterThan(whileStart);
		const loopBody = coverageGateScript.slice(whileStart, doneIdx);
		expect(loopBody).toContain(
			'timeout -k 10 "$coverage_file_timeout_s" bun test --isolate --coverage',
		);
		expect(loopBody).toContain(
			'if [ "$exit_code" -eq 124 ] || [ "$exit_code" -eq 137 ]; then',
		);
	});
});
