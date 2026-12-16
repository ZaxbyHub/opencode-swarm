/**
 * Acceptance check AC2 — the workflow fixture corpus and the malformed-control
 * rejection mechanism for the js-yaml 5 evaluation (issue #4186).
 *
 * Published contract (transfer record on issue #4186):
 *
 *   class: NEW-SURFACE
 *   argv:  bun --smol test tests/integration/d12-n09-ac2.test.ts --timeout 30000
 *   expect: The following filters did not match any test files: naming
 *           tests/integration/d12-n09-ac2.test.ts with nonzero exit on the
 *           audited base
 *
 * The spec did not exist at the audited base, so the base leg is an expected
 * ERROR. The head leg proves the two properties the parser candidate must
 * preserve:
 *
 *   1. every real workflow fixture parses to the expected structure — the
 *      `on` trigger mapping and the anchored job names survive;
 *   2. malformed controls are REJECTED, and the rejection mechanism is stated
 *      honestly: malformed YAML SYNTAX is rejected by the parser, while a
 *      syntactically valid document with an invalid workflow SHAPE is
 *      rejected by the workflow-shape check, which this suite EXECUTES.
 *
 * The import form is the named `load` export, which works on js-yaml 4 and
 * js-yaml 5 alike, so these assertions hold before and after the candidate is
 * adopted.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';
import {
	assertWorkflowShape,
	MALFORMED_YAML_CONTROLS,
	VALID_YAML_INVALID_WORKFLOW,
	WORKFLOW_ANCHORS,
	WorkflowShapeError,
} from '../helpers/js-yaml-qualification.ts';

const root = join(import.meta.dir, '..', '..');
const workflowsDir = join(root, '.github', 'workflows');

interface WorkflowJob {
	'runs-on'?: unknown;
	uses?: unknown;
	steps?: unknown;
}

interface WorkflowDocument {
	on?: unknown;
	jobs?: Record<string, WorkflowJob>;
}

const corpus = readdirSync(workflowsDir)
	.filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
	.sort();

function parseWorkflow(name: string): WorkflowDocument {
	return load(
		readFileSync(join(workflowsDir, name), 'utf8'),
	) as WorkflowDocument;
}

describe('js-yaml 5 evaluation — AC2 workflow fixtures and malformed controls', () => {
	test('the workflow corpus matches the anchored corpus', () => {
		expect(corpus).toEqual(Object.keys(WORKFLOW_ANCHORS).sort());
	});

	test.each(corpus)('%s parses to the expected workflow structure', (name) => {
		const document = parseWorkflow(name);
		expect(document).toBeTruthy();
		expect(typeof document).toBe('object');
		expect(Object.hasOwn(document, 'on')).toBe(true);
		const jobNames = Object.keys(document.jobs ?? {});
		expect(jobNames.length).toBeGreaterThan(0);
		for (const anchor of WORKFLOW_ANCHORS[name] ?? []) {
			expect({ name, anchor, present: jobNames.includes(anchor) }).toEqual({
				name,
				anchor,
				present: true,
			});
		}
		for (const jobName of jobNames) {
			const job = document.jobs?.[jobName];
			expect({ jobName, isObject: typeof job === 'object' }).toEqual({
				jobName,
				isObject: true,
			});
			const isReusable = typeof job?.uses === 'string';
			if (!isReusable) {
				expect(Array.isArray(job?.steps)).toBe(true);
			}
		}
		// The workflow-shape check accepts every real workflow file.
		expect(() => assertWorkflowShape(document)).not.toThrow();
	});

	test.each([
		...MALFORMED_YAML_CONTROLS,
	])('malformed YAML syntax is rejected: $name', (control) => {
		let threw = false;
		try {
			load(control.source);
		} catch {
			threw = true;
		}
		expect({ control: control.name, threw }).toEqual({
			control: control.name,
			threw: true,
		});
	});

	test('a valid YAML document with an invalid workflow shape is rejected by the shape check, not by the parser', () => {
		// The parser accepts the document: it is valid YAML.
		const parsed = load(VALID_YAML_INVALID_WORKFLOW.source) as WorkflowDocument;
		expect(parsed).toBeTruthy();
		expect(parsed.jobs).toBeUndefined();

		// The workflow-shape check is the mechanism that rejects it.
		let rejection: string | null = null;
		try {
			assertWorkflowShape(parsed);
		} catch (error) {
			rejection =
				error instanceof WorkflowShapeError
					? error.message
					: 'unexpected error';
		}
		expect({ rejected: rejection !== null, reason: rejection }).toEqual({
			rejected: true,
			reason: 'workflow document has no `jobs` mapping',
		});
	});

	test('the shape check accepts a real workflow and rejects the control', () => {
		const real = parseWorkflow('ci.yml');
		expect(() => assertWorkflowShape(real)).not.toThrow();
		const control = load(VALID_YAML_INVALID_WORKFLOW.source);
		expect(() => assertWorkflowShape(control)).toThrow(WorkflowShapeError);
	});
});
