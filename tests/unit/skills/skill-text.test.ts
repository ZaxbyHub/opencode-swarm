import { describe, expect, test } from 'bun:test';
import { canonicalTmpDir } from '../../helpers/tmpdir';
import { readRepoFile, section, sectionFlat } from './skill-text';

const DOC = [
	'# Title',
	'## Target',
	'first',
	'```md',
	'## Not a heading (backtick fence)',
	'```',
	'~~~~',
	'# Not a heading (tilde fence)',
	'```',
	'~~~',
	'still fenced: a shorter or different marker does not close it',
	'~~~~',
	'last',
	'## Next',
	'after',
].join('\n');

describe('skill-text helpers', () => {
	test('section skips heading-like lines inside backtick and tilde fences', () => {
		const body = section(DOC, '## Target');
		expect(body).toContain('first');
		expect(body).toContain('## Not a heading (backtick fence)');
		expect(body).toContain('# Not a heading (tilde fence)');
		expect(body).toContain('last');
		expect(body).not.toContain('## Next');
		expect(body).not.toContain('after');
	});

	test('section ends at the next same-level heading outside a fence', () => {
		expect(section(DOC, '## Next')).toBe('## Next\nafter');
	});

	test('a closing marker with trailing text does not close a fence; a backtick info string with a backtick does not open one', () => {
		const doc = [
			'## A',
			'```ts',
			'```not-a-close',
			'## Still fenced',
			'```',
			'``` inline `code` ```',
			'## B',
		].join('\n');
		const body = section(doc, '## A');
		expect(body).toContain('## Still fenced');
		expect(body).not.toContain('## B');
	});

	test('section starts at the first matching heading outside a fence', () => {
		const doc = [
			'## Intro',
			'```md',
			'## Target',
			'example only',
			'```',
			'## Target',
			'real',
			'### Sub',
			'nested',
			'## Next',
		].join('\n');
		expect(section(doc, '## Target')).toBe('## Target\nreal\n### Sub\nnested');
	});

	test('section throws on a missing heading', () => {
		expect(() => section(DOC, '## Missing')).toThrow(
			'heading not found: ## Missing',
		);
	});

	test('sectionFlat collapses whitespace runs', () => {
		expect(sectionFlat('## A\none\n\n  two', '## A')).toBe('## A one two');
	});

	test('readRepoFile resolves from the repository root, not the cwd', () => {
		const original = process.cwd();
		try {
			process.chdir(canonicalTmpDir());
			expect(JSON.parse(readRepoFile('package.json')).name).toBe(
				'opencode-swarm',
			);
		} finally {
			process.chdir(original);
		}
	});

	test('readRepoFile names the missing path', () => {
		expect(() => readRepoFile('does/not/exist.md')).toThrow(
			'skill-text: file not found: does/not/exist.md',
		);
	});
});
