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
		// Before R22, top-level-only alias resolution dropped this dynamic import.
		recordFailure('R22 function-local dynamic import', () => {
			expect(hasParserModuleReference(localAlias)).toBe(true);
			expect(isParserConsumer(localAlias)).toBe(true);
			expect(parserBindings(localAlias)).toContainEqual({
				form: 'other',
				alias: null,
			});
		});
		const discovered = await scanParserMentions(root);
		recordFailure('R22 inventory discovers function-local dynamic import', () =>
			expect(discovered.sort()).toEqual([
				'tests/helpers/function-local-import.ts',
				'tests/helpers/re-export.ts',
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
