import { expect } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyParserInputs } from './js-yaml-input-resolver.ts';
import {
	hasParserModuleReference,
	isParserConsumer,
	parserBindings,
	scanParserMentions,
} from './js-yaml-qualification.ts';

function classifySource(source: string): string[] {
	const root = mkdtempSync(
		join(tmpdir(), 'js-yaml-classification-regression-'),
	);
	try {
		writeFileSync(join(root, 'consumer.ts'), source);
		return classifyParserInputs(root, 'consumer.ts', 'load').classes;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

export async function runAc1ConsumerRegressions(): Promise<void> {
	const failures: string[] = [];
	const recordFailure = (finding: string, assertion: () => void): void => {
		try {
			assertion();
		} catch (error) {
			failures.push(
				`${finding}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const cwdBasename = [
		"import { load } from 'js-yaml';",
		"import { readdirSync, readFileSync } from 'node:fs';",
		"import { join } from 'node:path';",
		"for (const name of readdirSync('.github/workflows')) load(readFileSync(join('.', name), 'utf8'));",
	].join('\n');
	expect(classifySource(cwdBasename)).toEqual(['F5']);

	const directBasenameRead = [
		"import { load } from 'js-yaml';",
		"import { readdirSync, readFileSync } from 'node:fs';",
		"for (const name of readdirSync('.github/workflows')) load(readFileSync(name, 'utf8'));",
	].join('\n');
	// Before R21, readFileSync(name) retained the enumerated corpus identity
	// without proving the basename was read from the workflow directory.
	recordFailure('R21 direct basename read', () =>
		expect(classifySource(directBasenameRead)).toEqual(['F5']),
	);

	const reassignedParameter = [
		"import { load } from 'js-yaml';",
		"import { readFileSync } from 'node:fs';",
		"function parse(file) { file = 'elsewhere.yml'; load(readFileSync(file, 'utf8')); }",
		"parse('.github/workflows/ci.yml');",
	].join('\n');
	// Before R23, call-site values returned before the reassignment guard.
	recordFailure('R23 reassigned parameter', () =>
		expect(classifySource(reassignedParameter)).toEqual(['F5']),
	);

	for (const operator of ['+=', '||=', '&&=', '??=']) {
		const compoundReassignedParameter = [
			"import { load } from 'js-yaml';",
			"import { readFileSync } from 'node:fs';",
			`function parse(file) { file ${operator} '.bak'; load(readFileSync(file, 'utf8')); }`,
			"parse('.github/workflows/ci.yml');",
		].join('\n');
		// Before R24, compound parameter assignment retained the original F1 path.
		recordFailure(`R24 compound reassigned parameter ${operator}`, () =>
			expect(classifySource(compoundReassignedParameter)).toEqual(['F5']),
		);
	}

	const destructuringReassignedParameter = [
		"import { load } from 'js-yaml';",
		"import { readFileSync } from 'node:fs';",
		"function parse(file) { [file] = ['elsewhere.yml']; load(readFileSync(file, 'utf8')); }",
		"parse('.github/workflows/ci.yml');",
	].join('\n');
	// Before R26, destructuring assignment left the original call-site path in
	// the resolver environment and misclassified the read as F1.
	recordFailure('R26 destructuring reassigned parser input', () =>
		expect(classifySource(destructuringReassignedParameter)).toEqual(['F5']),
	);

	const reassignedDirectory = [
		"import { load } from 'js-yaml';",
		"import { readdirSync, readFileSync } from 'node:fs';",
		"import { join } from 'node:path';",
		"let dir = '.github/workflows'; dir = 'elsewhere';",
		"for (const name of readdirSync(dir)) load(readFileSync(join('.github/workflows', name), 'utf8'));",
	].join('\n');
	expect(classifySource(reassignedDirectory)).toEqual(['F5']);

	const variableImport =
		"const moduleName = 'js-yaml'; const yaml = await import(moduleName); yaml.load(x);";
	const reExport = "export { load } from 'js-yaml';";
	const root = mkdtempSync(join(tmpdir(), 'js-yaml-discovery-regression-'));
	try {
		mkdirSync(join(root, 'tests', 'helpers'), { recursive: true });
		writeFileSync(
			join(root, 'tests', 'helpers', 'variable-import.ts'),
			variableImport,
		);
		writeFileSync(join(root, 'tests', 'helpers', 're-export.ts'), reExport);
		const localAlias = [
			'async function f() {',
			"  const moduleName = 'js-yaml';",
			'  return import(moduleName);',
			'}',
		].join('\n');
		writeFileSync(
			join(root, 'tests', 'helpers', 'function-local-import.ts'),
			localAlias,
		);
		const unresolvedParameter = [
			'async function f(moduleName) { return import(moduleName); }',
			"f('js-yaml');",
		].join('\n');
		const mutableModuleName = [
			"let moduleName = 'other-package';",
			"moduleName = 'js-yaml';",
			'await import(moduleName);',
		].join('\n');
		const unrelatedParameter = [
			'async function f(moduleName) { return import(moduleName); }',
			"f('other-package');",
		].join('\n');
		const stableOtherPackage = [
			"const moduleName = 'other-package';",
			'import(moduleName);',
		].join('\n');
		recordFailure(
			'R22 leaves a resolved non-parser import out of inventory',
			() => expect(hasParserModuleReference(unrelatedParameter)).toBe(false),
		);
		// Before R25, the mutable binding's initial value hid the parser load.
		expect(hasParserModuleReference(stableOtherPackage)).toBe(false);
		recordFailure('R25 mutable module-name dynamic import', () => {
			expect(hasParserModuleReference(mutableModuleName)).toBe(true);
			expect(isParserConsumer(mutableModuleName)).toBe(true);
			expect(parserBindings(mutableModuleName)).toContainEqual({
				form: 'other',
				alias: null,
			});
		});
		writeFileSync(
			join(root, 'tests', 'helpers', 'unresolved-parameter-import.ts'),
			unresolvedParameter,
		);
		writeFileSync(
			join(root, 'tests', 'helpers', 'mutable-module-import.ts'),
			mutableModuleName,
		);
		writeFileSync(
			join(root, 'tests', 'helpers', 'stable-other-import.ts'),
			stableOtherPackage,
		);
		// Before R22, top-level-only alias resolution dropped this dynamic import.
		recordFailure('R22 function-local dynamic import', () => {
			expect(hasParserModuleReference(localAlias)).toBe(true);
			expect(isParserConsumer(localAlias)).toBe(true);
			expect(parserBindings(localAlias)).toContainEqual({
				form: 'other',
				alias: null,
			});
		});
		// Before R22, unresolved dynamic-load identifiers were omitted from the
		// bounded inventory instead of rejected as unsupported bindings.
		recordFailure('R22 unresolved parameter dynamic import', () => {
			expect(hasParserModuleReference(unresolvedParameter)).toBe(true);
			expect(isParserConsumer(unresolvedParameter)).toBe(true);
			expect(parserBindings(unresolvedParameter)).toContainEqual({
				form: 'other',
				alias: null,
			});
		});
		const discovered = await scanParserMentions(root);
		expect(discovered).not.toContain('tests/helpers/stable-other-import.ts');
		recordFailure('R22 inventory discovers dynamic imports', () =>
			expect(discovered.sort()).toEqual([
				'tests/helpers/function-local-import.ts',
				'tests/helpers/mutable-module-import.ts',
				'tests/helpers/re-export.ts',
				'tests/helpers/unresolved-parameter-import.ts',
				'tests/helpers/variable-import.ts',
			]),
		);
		for (const path of discovered) {
			const source = readFileSync(join(root, path), 'utf8');
			expect(hasParserModuleReference(source)).toBe(true);
			expect(isParserConsumer(source)).toBe(true);
			expect(parserBindings(source)).toContainEqual({
				form: 'other',
				alias: null,
			});
		}
		writeFileSync(
			join(root, 'tests', 'helpers', 'prose.ts'),
			'// js-yaml is only prose.',
		);
		expect(await scanParserMentions(root)).not.toContain(
			'tests/helpers/prose.ts',
		);
		if (failures.length > 0) throw new Error(failures.join('\n'));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
