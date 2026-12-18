// @ts-nocheck
/**
 * Adversarial Security Tests for the repository's CI workflows:
 * .github/workflows/ci.yml and .github/workflows/windows-container-ci.yml.
 *
 * Tests for:
 * - Expression injection risks (${{ }} with user-controlled data)
 * - Action version pinning (tags vs SHA)
 * - GITHUB_TOKEN permissions declaration
 * - Secret exposure risks
 * - Command injection patterns in run: steps
 *
 * The generic checker lives in ./workflow-security-tester.ts. The Windows
 * container workflow also gets explicit fork-safety assertions below.
 */

import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import yaml from 'js-yaml';
import { WorkflowSecurityTester } from './workflow-security-tester';

const workflowPath = (name: string) =>
	path.join(import.meta.dir, '..', '..', '.github', 'workflows', name);

describe('CI Workflow Security', () => {
	const tester = new WorkflowSecurityTester(workflowPath('ci.yml'));
	tester.load();
	tester.runAllTests();

	for (const result of (tester as any).testResults) {
		test(result.name, () => {
			expect(result.passed).toBe(true);
		});
	}
});

describe('Windows container CI workflow security', () => {
	const file = workflowPath('windows-container-ci.yml');
	const tester = new WorkflowSecurityTester(file);
	tester.load();
	tester.runAllTests();

	for (const result of (tester as any).testResults) {
		test(result.name, () => {
			expect(result.passed).toBe(true);
		});
	}

	const text = fs.readFileSync(file, 'utf8');
	const workflow = yaml.load(text) as any;
	const steps = Object.values(workflow.jobs).flatMap(
		(job: any) => job.steps ?? [],
	);

	test('has no pull_request_target trigger (fork code-execution vector)', () => {
		expect(text.includes('pull_request_target')).toBe(false);
		expect(Object.keys(workflow.on)).not.toContain('pull_request_target');
		expect(Object.keys(workflow.on)).toContain('pull_request');
	});

	test('grants the token contents: read only, at workflow and job level', () => {
		expect(workflow.permissions).toEqual({ contents: 'read' });
		for (const job of Object.values(workflow.jobs) as any[]) {
			expect(
				job.permissions === undefined || job.permissions?.contents === 'read',
			).toBe(true);
		}
	});

	test('every checkout sets persist-credentials: false', () => {
		const checkouts = steps.filter((step: any) =>
			String(step.uses ?? '').startsWith('actions/checkout@'),
		);
		expect(checkouts.length).toBeGreaterThan(0);
		for (const step of checkouts) {
			expect(step.with?.['persist-credentials']).toBe(false);
		}
	});

	test('references no secrets and no user-controlled event text', () => {
		expect(/\bsecrets\./.test(text)).toBe(false);
		// The only event payload field used is the numeric PR number in the
		// concurrency key (never in a run: step); event_name is not payload.
		const eventRefs = text.match(/github\.event\.[\w.]+/g) ?? [];
		expect([...new Set(eventRefs)]).toEqual([
			'github.event.pull_request.number',
		]);
		for (const step of steps) {
			expect(String(step.run ?? '')).not.toContain('${{');
		}
	});
});
