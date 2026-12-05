import { copyFileSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
	GENERATED_BUNDLED_SKILLS_ROOT,
	RETROSPECTIVE_EXTRACTOR_FILES,
	RETROSPECTIVE_SKILL,
} from '../src/config/retrospective-assets.js';

export function copyRetrospectiveAssetsToDist(root: string): void {
	const target = join(root, GENERATED_BUNDLED_SKILLS_ROOT, RETROSPECTIVE_SKILL);
	const canonicalSkill = join(root, '.opencode', 'skills', RETROSPECTIVE_SKILL);
	const files = [
		[join(canonicalSkill, 'SKILL.md'), join(target, 'SKILL.md')],
		...RETROSPECTIVE_EXTRACTOR_FILES.map((name) => [
			join(root, 'scripts', name),
			join(target, 'scripts', name),
		]),
	] as const;
	for (const [source] of files) {
		if (!lstatSync(source).isFile()) {
			throw new Error(`Expected a regular retrospective asset: ${source}`);
		}
	}
	mkdirSync(join(target, 'scripts'), { recursive: true });
	for (const [source, destination] of files) {
		copyFileSync(source, destination);
	}
}
