/**
 * Acceptance check AC1 — the bounded parser-consumer inventory for the
 * js-yaml 5 evaluation (issue #4186).
 *
 * Published contract (transfer record on issue #4186):
 *
 *   class: NEW-SURFACE
 *   argv:  bun --smol test tests/integration/d12-n09-ac1.test.ts --timeout 30000
 *   expect: The following filters did not match any test files: naming
 *           tests/integration/d12-n09-ac1.test.ts with nonzero exit on the
 *           audited base
 *
 * The spec did not exist at the audited base, so the base leg is an expected
 * ERROR. The head leg proves three things:
 *
 *   1. the bounded inventory enumerates EVERY parser consumer in the
 *      repository, and each consumer's fixture class matches the pinned
 *      classification, which is derived from the arguments the consumer
 *      actually hands to the parser;
 *   2. no consumer relies on the ESM default export that js-yaml 5 removed
 *      by design — every consumer binds the NAMED `load` export, which exists
 *      in js-yaml 4 and js-yaml 5 alike;
 *   3. the parser candidate and the TypeScript compiler are independent: the
 *      compiler still carries the recorded baseline declaration and locked
 *      resolution, and the parser's full runtime dependency closure cannot
 *      name it.
 *
 * The specs carry the assertions, so the frozen helper pins their bytes; the
 * digest check below is what makes that pin effective.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	classifyConsumer,
	EXPECTED_CONSUMERS,
	isParserConsumer,
	PARSER_REFERENCE_FORMS,
	parserBinding,
	publishedSpecDigestReport,
	readTypescriptIndependence,
	scanParserMentions,
	TYPESCRIPT_BASELINE,
	workflowCorpus,
} from '../helpers/js-yaml-qualification.ts';

describe('js-yaml 5 evaluation — AC1 bounded consumer inventory', () => {
	test('every parser consumer in the repository is on the bounded list', async () => {
		const mentions = await scanParserMentions();
		const consumers = mentions.filter((path) =>
			isParserConsumer(readFileSync(join(process.cwd(), path), 'utf8')),
		);
		expect(consumers.sort()).toEqual(
			EXPECTED_CONSUMERS.map((entry) => entry.path).sort(),
		);
	});

	test('every consumer is classified by the fixture it hands to the parser', () => {
		for (const entry of EXPECTED_CONSUMERS) {
			expect({
				path: entry.path,
				derived: classifyConsumer(entry.path),
			}).toEqual({
				path: entry.path,
				derived: {
					path: entry.path,
					fixtures: entry.fixtures,
					classes: entry.classes,
				},
			});
		}
	});

	test('no consumer has an opaque parser input', () => {
		for (const entry of EXPECTED_CONSUMERS) {
			expect({
				path: entry.path,
				opaque: entry.classes.includes('F5'),
			}).toEqual({
				path: entry.path,
				opaque: false,
			});
		}
	});

	test('every workflow fixture in the corpus is classified by a consumer', () => {
		const corpus = workflowCorpus();
		const named = new Set(
			EXPECTED_CONSUMERS.flatMap((entry) => entry.fixtures),
		);
		const corpusReaders = EXPECTED_CONSUMERS.filter((entry) =>
			entry.classes.includes('F4'),
		);
		for (const name of corpus) {
			expect({
				name,
				covered: named.has(name) || corpusReaders.length > 0,
			}).toEqual({ name, covered: true });
		}
		for (const name of named) {
			expect({ name, inCorpus: corpus.includes(name) }).toEqual({
				name,
				inCorpus: true,
			});
		}
	});

	test('every consumer binds the named `load` export, never the default', () => {
		for (const entry of EXPECTED_CONSUMERS) {
			const text = readFileSync(join(process.cwd(), entry.path), 'utf8');
			const binding = parserBinding(text);
			expect({
				path: entry.path,
				form: binding.form,
				alias: binding.alias,
			}).toEqual({
				path: entry.path,
				form: 'esm-named',
				alias: entry.alias,
			});
		}
	});

	test('the parser reference forms are all accounted for', () => {
		const formIds = PARSER_REFERENCE_FORMS.map((form) => form.id);
		expect(new Set(formIds).size).toBe(formIds.length);
		for (const id of [
			'esm-default',
			'esm-named',
			'esm-namespace',
			'cjs-require',
			'dynamic-import',
			'create-require',
			'subpath-import',
		] as const) {
			expect(formIds).toContain(id);
		}
	});

	test('the parser candidate cannot move the TypeScript compiler', () => {
		const independence = readTypescriptIndependence();
		// Fail closed: an unreadable parser manifest must not look like an
		// empty dependency closure.
		expect({
			parserManifestPresent: independence.parserManifestPresent,
		}).toEqual({ parserManifestPresent: true });
		expect({
			declared: independence.declared,
			baseline: TYPESCRIPT_BASELINE.declared,
		}).toEqual({
			declared: TYPESCRIPT_BASELINE.declared,
			baseline: TYPESCRIPT_BASELINE.declared,
		});
		expect({
			locked: independence.locked,
			baseline: TYPESCRIPT_BASELINE.locked,
		}).toEqual({
			locked: TYPESCRIPT_BASELINE.locked,
			baseline: TYPESCRIPT_BASELINE.locked,
		});
		expect({
			closure: independence.parserDependencyClosure.includes('typescript'),
		}).toEqual({ closure: false });
		// Fail closed: an unresolvable transitive branch means the closure was
		// only partially traversed and must not pass.
		expect({ unresolved: independence.unresolvedDependencies }).toEqual({
			unresolved: [],
		});
	});

	test('the published acceptance specs still match their frozen digests', () => {
		for (const report of publishedSpecDigestReport()) {
			expect({
				path: report.path,
				matches: report.matches,
				expected: report.expected,
				actual: report.actual,
			}).toEqual({
				path: report.path,
				matches: true,
				expected: report.expected,
				actual: report.expected,
			});
		}
	});
});
