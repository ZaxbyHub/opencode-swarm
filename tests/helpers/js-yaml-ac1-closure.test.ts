/** AC1 closure-regression group, imported by the published AC1 driver. */
import { describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalMkdtemp } from './tmpdir.ts';

describe('js-yaml 5 evaluation — dependency-closure regressions', () => {
	test('same-named nested installations do not hide later dependency branches', async () => {
		const tempRoot = canonicalMkdtemp('js-yaml-closure-regression-');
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
});
