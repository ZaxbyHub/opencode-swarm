import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/**
 * Static guard (issue #4266): a file here that reaches git must give every child
 * `envWithoutGitRedirects()`. An inherited GIT_DIR otherwise sends the fixture's
 * commits to the repository it names.
 *
 * A file reaches git when it holds a `git` argv, imports the freeze-gate
 * repository helper, or names the issue-tracer scripts, which run git.
 *
 * Residual: the scan sees direct spawn calls with an inline `env`. It does not
 * see an aliased spawn function, a call made inside another helper, or a
 * redirect variable that a caller adds through its own overrides.
 */
const FREEZE_HELPER = path.resolve(
	import.meta.dir,
	'../../helpers/freeze-gate-repo.ts',
);
const REACHES_GIT =
	/(?:\[|\b(?:spawn|execFile)(?:Sync)?\()\s*['"]git['"]|\bexec(?:Sync)?\(\s*['"`]git\s|freeze-gate-repo|issue-tracer\/scripts|(?:trace-check|repro-check|record-round|scan-deferred|generate-recurrence-table)\.sh|generate-checkpoint-artifacts\.mjs/;
const SPAWN_NAME = /^(?:spawn|execFile|exec)(?:Sync)?$/;
const SPAWN_OWNER = /^(?:Bun|cp|childProcess|child_process)$/;

function isSpawn(node: ts.Node): node is ts.CallExpression {
	if (!ts.isCallExpression(node)) return false;
	const callee = node.expression;
	if (ts.isIdentifier(callee)) return SPAWN_NAME.test(callee.text);
	// `regex.exec(...)` is not a spawn, so the owner must be a process module.
	return (
		ts.isPropertyAccessExpression(callee) &&
		SPAWN_NAME.test(callee.name.text) &&
		SPAWN_OWNER.test(callee.expression.getText())
	);
}

function isCleanEnvCall(node: ts.Expression): boolean {
	return (
		ts.isCallExpression(node) &&
		node.expression.getText() === 'envWithoutGitRedirects'
	);
}

/** The clean env, or an object that spreads it and never spreads process.env. */
function isCleanEnv(value: ts.Expression): boolean {
	if (isCleanEnvCall(value)) return true;
	if (!ts.isObjectLiteralExpression(value)) return false;
	const spreads = value.properties
		.filter(ts.isSpreadAssignment)
		.map((spread) => spread.expression);
	return (
		spreads.some(isCleanEnvCall) &&
		!spreads.some((spread) => /\bprocess\.env\b/.test(spread.getText()))
	);
}

function hasCleanEnv(call: ts.CallExpression): boolean {
	return call.arguments.some(
		(argument) =>
			ts.isObjectLiteralExpression(argument) &&
			argument.properties.some(
				(property) =>
					ts.isPropertyAssignment(property) &&
					property.name.getText() === 'env' &&
					isCleanEnv(property.initializer),
			),
	);
}

/** Line numbers of the spawn calls that can inherit git redirects. */
function unguardedSpawns(source: string): number[] {
	if (!REACHES_GIT.test(source)) return [];
	const file = ts.createSourceFile(
		'scan.ts',
		source,
		ts.ScriptTarget.Latest,
		true,
	);
	const lines: number[] = [];
	const visit = (node: ts.Node): void => {
		if (isSpawn(node) && !hasCleanEnv(node)) {
			lines.push(file.getLineAndCharacterOfPosition(node.getStart()).line + 1);
		}
		ts.forEachChild(node, visit);
	};
	visit(file);
	return lines;
}

test('no file here reaches git with an inherited environment', () => {
	const files = fs
		.readdirSync(import.meta.dir)
		.filter((name) => name.endsWith('.ts'))
		.map((name) => path.join(import.meta.dir, name));
	const unguarded = [...files, FREEZE_HELPER].flatMap((file) =>
		unguardedSpawns(fs.readFileSync(file, 'utf8')).map(
			(line) => `${path.basename(file)}:${line}`,
		),
	);
	expect(unguarded).toEqual([]);
});

const CLEAN = 'env: envWithoutGitRedirects()';

test.each([
	['git argv', `Bun.spawnSync({ cmd: ['git', 'init'], ${CLEAN} })`],
	[
		'spread',
		`spawnSync('git', a, { env: { ...envWithoutGitRedirects(), A } })`,
	],
	['paren in a string', `Bun.spawn(['git', ')'], { ${CLEAN} })`],
	['no git', "Bun.spawnSync({ cmd: ['ls'] })"],
	['regex exec', `/x/.exec(s); run(['git', 'init'])`],
	['spawn text in a string', 'const s = "spawnSync(\'git\', [])";'],
])('accepts: %s', (_name, source) => {
	expect(unguardedSpawns(source)).toEqual([]);
});

test.each([
	['no env', "Bun.spawnSync({ cmd: ['git', 'init'], cwd })"],
	['process env', "spawnSync('git', a, { env: { ...process.env } })"],
	[
		'process env after the clean env',
		"spawn('git', a, { env: { ...envWithoutGitRedirects(), ...process.env } })",
	],
	['execSync', "execSync('git init')"],
	['execFile', "execFile('git', ['init'])"],
	['clean env only in a comment', `spawnSync('git', a /* ${CLEAN} */)`],
	[
		'freeze helper',
		"import 'freeze-gate-repo'; Bun.spawn(['node', G], { cwd })",
	],
	['issue-tracer script', "Bun.spawn(['bash', 'x/trace-check.sh'], { cwd })"],
])('rejects: %s', (_name, source) => {
	expect(unguardedSpawns(source)).toEqual([1]);
});
