/**
 * PR #4160 C-2: the pipeline-property link target predicate
 * (`@{…; Target=…} | New-Item`) recognizes every expansion spelling. The
 * regex used to carry a literal space (`/[$`%!] /`), so `%TEMP%\x` and
 * `!X!` read as literal paths. At the gate the junction arm usually refuses
 * these targets first, so the predicate is pinned directly.
 */
import { describe, expect, test } from 'bun:test';
import { isUnresolvablePipedLinkTarget } from '../../../../src/hooks/guardrails/tool-before';

describe('isUnresolvablePipedLinkTarget', () => {
	for (const target of [
		'%TEMP%\\x',
		'%TEMP%',
		'!X!',
		'a!B!c',
		'$env:TEMP',
		'$HOME/x',
		'x$',
		'`whoami`',
		'~/x',
		'(Get-Location)',
		'{x}',
		'@x',
		'',
		undefined,
	]) {
		test(`is unresolvable: ${JSON.stringify(target)}`, () => {
			expect(isUnresolvablePipedLinkTarget(target)).toBe(true);
		});
	}

	for (const target of ['lnk', 'src\\x', 'src/x', '..\\outside', 'C:\\x']) {
		test(`is a literal path: ${JSON.stringify(target)}`, () => {
			expect(isUnresolvablePipedLinkTarget(target)).toBe(false);
		});
	}
});
