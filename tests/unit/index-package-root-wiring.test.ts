import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');
const source = readFileSync(join(ROOT, 'src/index.ts'), 'utf-8');

describe('src/index.ts threads PACKAGE_ROOT into bundled-workflow readiness consumers', () => {
	it('registerPrEventSubscribers options include packageRoot: PACKAGE_ROOT', () => {
		const start = source.indexOf('registerPrEventSubscribers({');
		expect(start).toBeGreaterThan(-1);
		const end = source.indexOf('});', start);
		expect(source.slice(start, end)).toContain('packageRoot: PACKAGE_ROOT');
	});

	it('buildPluginToolObject call passes PACKAGE_ROOT', () => {
		const start = source.indexOf('tool: buildPluginToolObject(');
		expect(start).toBeGreaterThan(-1);
		const end = source.indexOf('\n\t\t),', start);
		expect(end).toBeGreaterThan(start);
		expect(source.slice(start, end)).toContain('PACKAGE_ROOT');
	});
});
