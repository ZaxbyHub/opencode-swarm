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
	const cwdBasename = [
		"import { load } from 'js-yaml';",
		"import { readdirSync, readFileSync } from 'node:fs';",
		"import { join } from 'node:path';",
		"for (const name of readdirSync('.github/workflows')) load(readFileSync(join('.', name), 'utf8'));",
	].join('\n');
	expect(classifySource(cwdBasename)).toEqual(['F5']);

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
		const discovered = await scanParserMentions(root);
		expect(discovered.sort()).toEqual([
			'tests/helpers/re-export.ts',
			'tests/helpers/variable-import.ts',
		]);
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
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
