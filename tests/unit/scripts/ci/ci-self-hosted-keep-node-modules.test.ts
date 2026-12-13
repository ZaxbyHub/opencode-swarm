import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

/*
 * Keep-node_modules contract for self-hosted-capable CI jobs (split out of
 * ci-self-hosted-routing.test.ts to respect the test-file line cap). A
 * persistent self-hosted runner must not lose node_modules to the default
 * checkout clean, and a kept node_modules is only valid for the bun.lock it
 * was built from.
 */

const WORKFLOWS_DIR = join(import.meta.dir, '../../../../.github/workflows');

function parseWorkflow(name: string): any {
	const text = readFileSync(join(WORKFLOWS_DIR, name), 'utf8').replace(
		/\r\n/g,
		'\n',
	);
	return yaml.load(text) as any;
}

/** The `runs-on` value of a job, as a raw string (or '' when absent). */
function runsOnOf(job: any): string {
	const runsOn = job?.['runs-on'];
	if (typeof runsOn === 'string') return runsOn;
	if (Array.isArray(runsOn)) return `[${runsOn.join(', ')}]`;
	return '';
}

/** True when the runs-on value can resolve to the self-hosted runner. */
function canUseSelfHosted(runsOn: string): boolean {
	return runsOn.includes('self-hosted');
}

const CLEAN_STEP = 'Clean checkout but keep node_modules';
const MARKER_STEP = 'Record node_modules lockfile hash';
const CACHE_STEP = 'Cache bun dependencies';
/** Labels of keep-node_modules jobs that legitimately never run bun install. */
const NO_INSTALL_JOBS = ['ci.yml coverage'];

/**
 * Asserts a self-hosted-capable job pairs `checkout clean: false` with the
 * clean step, orders it after (and under the same condition as) the checkout,
 * guards node_modules by bun.lock hash, and records the hash after install.
 */
function assertKeepsNodeModules(label: string, job: any): void {
	const steps: any[] = job?.steps ?? [];
	const checkoutIdx = steps.findIndex((step) =>
		String(step.uses ?? '').startsWith('actions/checkout@'),
	);
	expect(checkoutIdx, `${label} has a checkout`).toBeGreaterThanOrEqual(0);
	const checkout = steps[checkoutIdx];
	expect(checkout?.with?.clean, `${label} checkout clean`).toBe(false);
	const cleanIdx = steps.findIndex((step) => step.name === CLEAN_STEP);
	expect(cleanIdx, `${label} paired clean`).toBeGreaterThanOrEqual(0);
	expect(cleanIdx, `${label} clean runs after checkout`).toBeGreaterThan(
		checkoutIdx,
	);
	const clean = steps[cleanIdx];
	expect(String(clean.run)).toMatch(
		/git clean -ffdx -e \/node_modules(?![\w./-])/,
	);
	expect(String(clean.if)).toContain("runner.environment == 'self-hosted'");
	if (checkout.if) {
		expect(String(clean.if), `${label} clean inherits checkout if`).toContain(
			String(checkout.if),
		);
	}
	// Lockfile guard: a kept node_modules is only valid for the bun.lock it was built from.
	// Exact command (not a prefix): `bun.lockX` or a dropped cmp must not pass.
	expect(String(clean.run), `${label} lockfile guard`).toMatch(
		/! git hash-object bun\.lock \| cmp -s - node_modules\/\.bun-lock-hash(?![\w./-])/,
	);
	expect(String(clean.run)).toContain('node_modules/.bun-lock-hash');
	expect(String(clean.run)).toContain('rm -rf node_modules');
	expect(clean.shell).toBe('bash');
	const installIdx = steps.findIndex(
		(step) => String(step.run ?? '').trim() === 'bun install --frozen-lockfile',
	);
	if (installIdx < 0) {
		// Only jobs that genuinely never install may skip the marker checks.
		expect(NO_INSTALL_JOBS, `${label} has no install step`).toContain(label);
		return;
	}
	const marker = steps[installIdx + 1];
	expect(marker?.name, `${label} records hash right after install`).toBe(
		MARKER_STEP,
	);
	expect(String(marker.if)).toContain("runner.environment == 'self-hosted'");
	if (steps[installIdx].if) {
		expect(String(marker.if)).toContain(String(steps[installIdx].if));
	}
	expect(String(marker.run).trim()).toMatch(
		/^git hash-object bun\.lock > node_modules\/\.bun-lock-hash$/,
	);
	expect(marker.shell).toBe('bash');
}

describe('self-hosted runner keep-node_modules contract', () => {
	test('self-hosted jobs keep node_modules and Mac jobs skip actions/cache', () => {
		// A default checkout clean deletes node_modules on a persistent runner.
		// Every job that can land on one must opt out and run the paired clean.
		// A later edit that drops only one half silently wipes the next job.
		const jobs = Object.entries<any>(parseWorkflow('ci.yml').jobs ?? {});
		const selfHostedJobs = jobs.filter(([, job]) =>
			canUseSelfHosted(runsOnOf(job)),
		);
		expect(selfHostedJobs.length).toBeGreaterThan(0);
		for (const [name, job] of selfHostedJobs) {
			assertKeepsNodeModules(`ci.yml ${name}`, job);
		}
		// Derive (not hard-code) the jobs that can land on a self-hosted Mac.
		const macJobs = selfHostedJobs.filter(([, job]) =>
			/macOS/.test(runsOnOf(job)),
		);
		expect(macJobs.length).toBeGreaterThan(0);
		// The jobs known to run on the Mac pool must be in the derived set.
		const macNames = macJobs.map(([name]) => name);
		expect(macNames).toContain('memory-recall-regression');
		expect(macNames).toContain('unit');
		for (const [name, job] of macJobs) {
			const cache = (job.steps ?? []).find(
				(step: { name?: string }) => step.name === CACHE_STEP,
			);
			expect(cache, `${name} has a '${CACHE_STEP}' step`).toBeDefined();
			expect(String(cache.if), `${name} skips Mac pool cache`).toContain(
				"!(runner.environment == 'self-hosted' && runner.os == 'macOS')",
			);
		}
		const host = parseWorkflow('host-contract-check.yml').jobs?.check;
		expect(canUseSelfHosted(runsOnOf(host))).toBe(true);
		assertKeepsNodeModules('host-contract-check.yml check', host);
	});
});
