import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { copyRetrospectiveAssetsToDist } from '../../../scripts/copy-retrospective-assets';
import { RETROSPECTIVE_EXTRACTOR_FILES } from '../../../src/config/retrospective-assets';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

test('the retrospective build refuses redirected output', () => {
	const { dir, cleanup } = createSafeTestDir('swarm-retrospective-build-');
	try {
		const skill = join(dir, '.opencode', 'skills', 'session-retrospective');
		const scripts = join(dir, 'scripts');
		const outsideDist = join(dir, 'other-output');
		mkdirSync(skill, { recursive: true });
		mkdirSync(scripts);
		mkdirSync(outsideDist);
		writeFileSync(join(skill, 'SKILL.md'), 'test skill\n');
		for (const name of RETROSPECTIVE_EXTRACTOR_FILES) {
			writeFileSync(join(scripts, name), '# fixture\n');
		}
		symlinkSync(
			outsideDist,
			join(dir, 'dist'),
			process.platform === 'win32' ? 'junction' : 'dir',
		);

		expect(() => copyRetrospectiveAssetsToDist(dir)).toThrow(
			'regular build output directory',
		);
		expect(readdirSync(outsideDist)).toEqual([]);
	} finally {
		cleanup();
	}
});
