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
 * The specs carry the assertions, so the frozen module pins their bytes; this
 * *digest assertion below* makes that pin effective.
 */
import { describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyParserInputs } from '../helpers/js-yaml-input-resolver.ts';
import {
	classifyConsumer,
	EXPECTED_CONSUMERS,
	isParserConsumer,
	PARSER_REFERENCE_FORMS,
	parserBinding,
	parserBindings,
	publishedSpecDigestReport,
	readTypescriptIndependence,
	scanParserMentions,
	TYPESCRIPT_BASELINE,
	workflowCorpus,
} from '../helpers/js-yaml-qualification.ts';

function classifyConsumerSource(source: string): string[] {
	const tempRoot = mkdtempSync(join(tmpdir(), 'js-yaml-resolver-regression-'));
	try {
		writeFileSync(join(tempRoot, 'consumer.ts'), source);
		return classifyParserInputs(tempRoot, 'consumer.ts', 'load').classes;
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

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

	test('every parser import in every consumer binds only the named `load` export', () => {
		for (const entry of EXPECTED_CONSUMERS) {
			const text = readFileSync(join(process.cwd(), entry.path), 'utf8');
			const bindings = parserBindings(text);
			expect({ path: entry.path, bindings }).toEqual({
				path: entry.path,
				bindings: [{ form: 'esm-named', alias: entry.alias }],
			});
		}
	});

	test('combined default and named imports are inventoried as unsupported default bindings', () => {
		const combined = "import yaml, { load } from 'js-yaml';";
		expect(isParserConsumer(combined)).toBe(true);
		expect(
			PARSER_REFERENCE_FORMS.some((form) => form.pattern.test(combined)),
		).toBe(true);
		// Route combined default syntax to the existing unsupported-default rejection.
		expect(parserBinding(combined)).toEqual({
			form: 'esm-default',
			alias: 'yaml',
		});
	});

	test('combined default and namespace imports stay in the parser inventory', () => {
		const combined = "import yaml, * as ns from 'js-yaml';";
		// Before R8, the inventory filter recognized none of the separate import
		// forms even though parserBinding already rejected this default binding.
		expect(isParserConsumer(combined)).toBe(true);
		expect(parserBinding(combined)).toEqual({
			form: 'esm-default',
			alias: 'yaml',
		});
	});

	test('unknown enumerated directory cannot fall back into the workflow corpus', () => {
		const tempRoot = mkdtempSync(join(tmpdir(), 'js-yaml-corpus-regression-'));
		try {
			writeFileSync(
				join(tempRoot, 'consumer.ts'),
				[
					"import { load } from 'js-yaml';",
					"import { readdirSync } from 'node:fs';",
					"import { join } from 'node:path';",
					'const files = readdirSync(unknownDirectory);',
					"for (const filePath of files) load(join('.github/workflows', filePath));",
					'',
				].join('\n'),
			);
			expect(
				classifyParserInputs(tempRoot, 'consumer.ts', 'load').classes,
			).toEqual(['F5']);
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test('unknown import.meta directory component is classified as F5 (R9)', () => {
		// Before R9, import.meta resolution replaced the unknown component with
		// an empty string and misclassified the remaining workflow corpus as F4.
		expect(
			classifyConsumerSource(
				[
					"import { load } from 'js-yaml';",
					"import { readdirSync } from 'node:fs';",
					"import { join, resolve } from 'node:path';",
					"const workflowFiles = readdirSync(resolve(import.meta.dir, unknownDirectory, '.github/workflows'));",
					"for (const filePath of workflowFiles) load(join('.github/workflows', filePath));",
					'',
				].join('\n'),
			),
		).toEqual(['F5']);
	});

	test('unknown property component in a path is classified as F5 (R10)', () => {
		// Before R10, the unknown property was discarded while the known
		// workflow path remained classifiable as F1.
		expect(
			classifyConsumerSource(
				[
					"import { load } from 'js-yaml';",
					"import { join } from 'node:path';",
					"load(join('.github/workflows', configuration.workflowDirectory));",
					'',
				].join('\n'),
			),
		).toEqual(['F5']);
	});

	test('declared opaque path component is classified as F5 (R10)', () => {
		// Before R10, the declared identifier bypassed the bare-unknown check,
		// leaving the known workflow directory classified as F1.
		expect(
			classifyConsumerSource(
				[
					"import { load } from 'js-yaml';",
					"import { join } from 'node:path';",
					'const unknownDirectory = findDirectory();',
					"load(join('.github/workflows', unknownDirectory));",
					'',
				].join('\n'),
			),
		).toEqual(['F5']);
	});

	test('unknown component beside corpus input is classified as F5 (R10)', () => {
		// Before R10, corpus composition dropped the unknown component and
		// classified this parser input as F4.
		expect(
			classifyConsumerSource(
				[
					"import { load } from 'js-yaml';",
					"import { readdirSync } from 'node:fs';",
					"import { resolve } from 'node:path';",
					"const workflowFiles = readdirSync(resolve(import.meta.dir, '.github/workflows'));",
					"for (const filePath of workflowFiles) load(resolve('.github/workflows', filePath, unknownDirectory));",
					'',
				].join('\n'),
			),
		).toEqual(['F5']);
	});

	test('R15 rejects a known path component outside the corpus directory', () => {
		// Before R15, the corpus identity erased `elsewhere` and produced F4.
		expect(
			classifyConsumerSource(
				"import { load } from 'js-yaml';\nimport { readdirSync, readFileSync } from 'node:fs';\nimport { join } from 'node:path';\nfor (const filePath of readdirSync('.github/workflows')) load(readFileSync(join('elsewhere', filePath), 'utf8'));",
			),
		).toEqual(['F5']);
	});

	test('R16 rejects a named import combined with a template-literal require', () => {
		// Before R16, discovery and binding validation missed the template literal.
		// The require reference is assembled from pieces so this spec file's own
		// source is not discovered as a parser consumer by the repository census.
		const mixed = [
			"import { load } from 'js-yaml';",
			'const yaml = require(' + '`js-yaml`' + ');',
		].join('\n');
		expect(isParserConsumer(mixed)).toBe(true);
		expect(parserBindings(mixed)).toEqual([
			{ form: 'esm-named', alias: 'load' },
			{ form: 'other', alias: null },
		]);
	});

	test('R12 rejects a corpus path with an unknown conditional alternative', () => {
		// Before R12, the unresolved branch was filtered out and the corpus stayed F4.
		expect(
			classifyConsumerSource(
				[
					"import { load } from 'js-yaml';",
					"import { readdirSync } from 'node:fs';",
					"import { join } from 'node:path';",
					"const files = readdirSync(flag ? '.github/workflows' : unknownDirectory);",
					"for (const filePath of files) load(join('.github/workflows', filePath));",
				].join('\n'),
			),
		).toEqual(['F5']);
	});

	test('R13 rejects a corpus map with an opaque replacement callback', () => {
		// Before R13, map's callback was ignored and the original corpus stayed F4.
		expect(
			classifyConsumerSource(
				[
					"import { load } from 'js-yaml';",
					"import { readdirSync } from 'node:fs';",
					"import { join } from 'node:path';",
					"const files = readdirSync('.github/workflows').map(() => externalPath());",
					"for (const filePath of files) load(join('.github/workflows', filePath));",
				].join('\n'),
			),
		).toEqual(['F5']);
	});

	test('R14 rejects a named import combined with a require reference', () => {
		const mixed = [
			"import { load } from 'js-yaml';",
			'const yaml = require(' + "'js-yaml'" + ');',
		].join('\n');
		// Before R14, parserBindings reported only the accepted import declaration.
		const bindings = parserBindings(mixed);
		expect(isParserConsumer(mixed)).toBe(true);
		expect(bindings).toEqual([
			{ form: 'esm-named', alias: 'load' },
			{ form: 'other', alias: null },
		]);
		expect(
			bindings.every(
				(binding) => binding.form === 'esm-named' && binding.alias === 'load',
			),
		).toBe(false);
	});

	test('a separate default parser import rejects a mixed consumer (R11)', () => {
		const mixed = [
			"import { load } from 'js-yaml';",
			"import yaml from 'js-yaml';",
			'',
		].join('\n');
		// Before R11, parserBinding returned after the acceptable named import,
		// masking the unsupported default import later in the same file.
		const bindings = parserBindings(mixed);
		expect(bindings).toEqual([
			{ form: 'esm-named', alias: 'load' },
			{ form: 'esm-default', alias: 'yaml' },
		]);
		expect(
			bindings.every(
				(binding) => binding.form === 'esm-named' && binding.alias === 'load',
			),
		).toBe(false);
		expect(parserBinding(mixed)).toEqual({
			form: 'esm-default',
			alias: 'yaml',
		});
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
			'unsupported-template-reference',
		] as const) {
			expect(formIds).toContain(id);
		}
	});

	test('same-named nested installations do not hide later dependency branches', async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), 'js-yaml-closure-regression-'));
		const modules = join(tempRoot, 'node_modules');
		const writePackage = (
			packageDir: string,
			name: string,
			dependencies: Record<string, string> = {},
		) => {
			mkdirSync(packageDir, { recursive: true });
			writeFileSync(
				join(packageDir, 'package.json'),
				JSON.stringify({ name, version: '1.0.0', dependencies }),
			);
		};
		try {
			mkdirSync(modules, { recursive: true });
			writeFileSync(
				join(tempRoot, 'package.json'),
				JSON.stringify({ dependencies: { 'js-yaml': '^4.1.0' } }),
			);
			writeFileSync(
				join(tempRoot, 'bun.lock'),
				'"typescript": ["typescript@5.9.3"],',
			);
			writePackage(join(modules, 'js-yaml'), 'js-yaml', {
				'branch-a': '1.0.0',
				'branch-b': '1.0.0',
			});
			writePackage(join(modules, 'branch-a'), 'branch-a', {
				'repeated-package': '1.0.0',
				'branch-a-only': '1.0.0',
			});
			writePackage(join(modules, 'branch-b'), 'branch-b', {
				'z-branch': '1.0.0',
				'repeated-package': '2.0.0',
			});
			writePackage(join(modules, 'z-branch'), 'z-branch', {
				'repeated-package': '2.0.0',
			});
			writePackage(
				join(modules, 'branch-a', 'node_modules', 'repeated-package'),
				'repeated-package',
			);
			writePackage(
				join(modules, 'branch-b', 'node_modules', 'repeated-package'),
				'repeated-package',
				{ typescript: '5.9.3' },
			);
			writePackage(join(modules, 'typescript'), 'typescript');
			writePackage(join(modules, 'branch-a-only'), 'branch-a-only');

			const helperPath = resolve(
				process.cwd(),
				'tests/helpers/js-yaml-qualification.ts',
			);
			const resolverHelperPath = resolve(
				process.cwd(),
				'tests/helpers/js-yaml-input-resolver.ts',
			);
			const source = readFileSync(helperPath, 'utf8');
			const isolatedSource = source.replace(
				/resolve\(import\.meta\.dir, '\.\.\/\.\.'\)/,
				JSON.stringify(tempRoot),
			);
			expect(isolatedSource).not.toBe(source);
			const resolverPath = join(tempRoot, 'js-yaml-input-resolver.ts');
			const typescriptPath = resolve(
				process.cwd(),
				'node_modules/typescript/lib/typescript.js',
			).replace(/\\/g, '/');
			writeFileSync(
				resolverPath,
				readFileSync(resolverHelperPath, 'utf8').replace(
					"from 'typescript';",
					`from '${typescriptPath}'`,
				),
			);
			writeFileSync(
				join(tempRoot, 'js-yaml-qualification.ts'),
				isolatedSource.replace(
					"from 'typescript';",
					`from '${typescriptPath}'`,
				),
			);
			const isolatedUrl = pathToFileURL(
				join(tempRoot, 'js-yaml-qualification.ts'),
			).href;
			const { readTypescriptIndependence: readIsolated } = await import(
				isolatedUrl
			);
			const closure = readIsolated().parserDependencyClosure;
			expect(closure).toContain('branch-a-only');
			expect(closure).toContain('typescript');
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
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
