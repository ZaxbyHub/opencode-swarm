import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Static guard (issue #4266): a file here that spawns git must give every child
 * `envWithoutGitRedirects()`. An inherited GIT_DIR otherwise sends the fixture's
 * commits to the repository it names.
 *
 * Residual: the scan sees spawn calls written in this directory, not calls made
 * inside imported helpers.
 */
const GIT_ARGV = /(?:\[|\bspawn(?:Sync)?\(|\bexecFileSync\()\s*['"]git['"]/;
const SPAWN_CALL = /\b(?:Bun\.spawn|spawnSync|spawn|execFileSync)\(/g;

/** Text of each spawn call, up to its balanced closing parenthesis. */
function spawnCalls(source: string): string[] {
	return [...source.matchAll(SPAWN_CALL)].map((match) => {
		let end = match.index + match[0].length;
		for (let depth = 1; depth > 0 && end < source.length; end += 1) {
			if (source[end] === '(') depth += 1;
			if (source[end] === ')') depth -= 1;
		}
		return source.slice(match.index, end);
	});
}

function isUnguarded(source: string): boolean {
	return (
		GIT_ARGV.test(source) &&
		spawnCalls(source).some(
			(call) => !call.includes('envWithoutGitRedirects()'),
		)
	);
}

test('no file here spawns git with an inherited environment', () => {
	const unguarded = fs
		.readdirSync(import.meta.dir)
		.filter((name) => name.endsWith('.ts'))
		.filter((name) => name !== path.basename(import.meta.path))
		.filter((name) =>
			isUnguarded(fs.readFileSync(path.join(import.meta.dir, name), 'utf8')),
		);
	expect(unguarded).toEqual([]);
});

test('the scan tells a guarded git spawn from an unguarded one', () => {
	const call = (env: string) =>
		`Bun.spawnSync({ cmd: ['git', 'init'], ${env} })`;
	const clean = call('env: envWithoutGitRedirects()');
	expect(isUnguarded(clean)).toBe(false);
	expect(isUnguarded(call('cwd: root'))).toBe(true);
	expect(isUnguarded(call('env: { ...process.env }'))).toBe(true);
	expect(isUnguarded(`${clean};\n${call('cwd: root')}`)).toBe(true);
	expect(isUnguarded("Bun.spawnSync({ cmd: ['ls'] })")).toBe(false);
});
