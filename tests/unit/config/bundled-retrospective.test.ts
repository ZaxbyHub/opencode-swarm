import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	_test_exports,
	BUNDLED_PROJECT_SKILL_ROOT,
	syncBundledProjectSkillsIfMissingAsync,
} from '../../../src/config/bundled-skills';
import {
	GENERATED_BUNDLED_SKILLS_ROOT,
	RETROSPECTIVE_EXTRACTOR_FILES,
	RETROSPECTIVE_SKILL,
} from '../../../src/config/retrospective-assets';
import { clearDeferredWarnings } from '../../../src/services/warning-buffer';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

test.each([
	'complete',
	'missing',
	'directory',
] as const)('generated retrospective materialization with %s extractor assets', async (state) => {
	const { dir, cleanup } = createSafeTestDir('swarm-retrospective-assets-');
	try {
		const packageRoot = join(dir, 'package');
		const projectRoot = join(dir, 'project');
		const source = join(
			packageRoot,
			GENERATED_BUNDLED_SKILLS_ROOT,
			RETROSPECTIVE_SKILL,
		);
		const installed = join(
			projectRoot,
			BUNDLED_PROJECT_SKILL_ROOT,
			RETROSPECTIVE_SKILL,
		);
		const native = join(
			projectRoot,
			'.opencode',
			'skills',
			RETROSPECTIVE_SKILL,
		);
		mkdirSync(join(source, 'scripts'), { recursive: true });
		mkdirSync(native, { recursive: true });
		writeFileSync(join(native, 'SKILL.md'), 'native project skill\n');
		writeFileSync(join(packageRoot, 'dist', 'index.js'), '// built package\n');
		writeFileSync(join(source, 'SKILL.md'), 'generated packaged skill\n');
		for (const file of RETROSPECTIVE_EXTRACTOR_FILES) {
			const asset = join(source, 'scripts', file);
			if (file === 'retrospective_sources.py' && state !== 'complete') {
				if (state === 'directory') mkdirSync(asset);
				continue;
			}
			writeFileSync(asset, `# fixture ${file}\n`);
		}

		await syncBundledProjectSkillsIfMissingAsync(
			projectRoot,
			packageRoot,
			true,
		);

		expect(readFileSync(join(native, 'SKILL.md'), 'utf8')).toBe(
			'native project skill\n',
		);
		if (state !== 'complete') {
			expect(_test_exports.materializationOutcomeFor(projectRoot)).toBe(
				'failed',
			);
			expect(existsSync(installed)).toBe(false);
			return;
		}

		expect(_test_exports.materializationOutcomeFor(projectRoot)).toBe(
			'materialized',
		);
		expect(readFileSync(join(installed, 'SKILL.md'))).toEqual(
			readFileSync(join(source, 'SKILL.md')),
		);
		for (const file of RETROSPECTIVE_EXTRACTOR_FILES) {
			expect(readFileSync(join(installed, 'scripts', file))).toEqual(
				readFileSync(join(source, 'scripts', file)),
			);
		}
	} finally {
		_test_exports.resetBundledProjectSkillSyncCache();
		clearDeferredWarnings();
		cleanup();
	}
});
