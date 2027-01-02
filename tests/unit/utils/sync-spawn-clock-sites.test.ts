/**
 * #4396 guard: every synchronous child process in `src` is preceded by
 * `refreshSyncSpawnClock();` or has a reason in `EXEMPT`. Without the refresh,
 * Bun for Windows gives the call less time than its limit.
 *
 * WHEN THIS FAILS for a call you added: put `refreshSyncSpawnClock();` in the
 * statement directly before it (`src/utils/sync-spawn-clock.ts`). Add an entry
 * only if the call cannot get a short limit.
 *
 * `bun-compat.ts` stays without the refresh: Node runs it from source and
 * cannot resolve a relative `.js` import. So the callers of `bunSpawnSync`
 * refresh.
 *
 * A sync spawn function may only be called, or be kept under a name below.
 * Anything else (another name, `['spawnSync']`, `.call`, passing it on) needs
 * an entry. Not seen: a seam with a new name that is not filled from one of
 * these names (for example a wrapper function: only its own call is checked),
 * and a name built at run time. A "follows another synchronous spawn" entry is
 * a count: the scan does not check that the two calls are still adjacent.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

const ROOT = path.resolve(import.meta.dir, '../../..');
const SYNC_SPAWNS = new Set([
	'spawnSync',
	'nodeSpawnSync',
	'execFileSync',
	'execSync',
	'spawnRunner',
	'spawnSyncImpl',
	'bunSpawnSync',
]);

const BY_SEAM = 'the git/branch seam refreshes';
const FOLLOWS = 'directly follows another synchronous spawn';
const NOT_WINDOWS = 'runs on Linux and macOS only';

/** Keyed by `file#function`: the number of calls and why they need nothing. */
const EXEMPT: Record<string, [number, string]> = {
	'src/commands/_shared/url-security.ts#detectGitRemote': [
		1,
		'the seam in this file refreshes',
	],
	'src/epic/git-once.ts#spawnOnce': [1, BY_SEAM],
	'src/git/branch.ts#gitExec': [1, BY_SEAM],
	'src/turbo/lean/upstream-committed.ts#probe': [1, BY_SEAM],
	'src/git/pr.ts#spawnSyncWithTransientRetry': [
		1,
		'the seam in this file refreshes',
	],
	'src/tools/checkpoint.ts#captureIndexEntryForBackup': [1, FOLLOWS],
	'src/tools/diff.ts#execute': [2, FOLLOWS],
	'src/tools/diff.ts#getContentFromRef': [1, FOLLOWS],
	'src/mutation/engine.ts#runLegacyTestSeam': [1, 'test seam only'],
	'src/sandbox/capability-probe.ts#runBoundedSync': [1, NOT_WINDOWS],
	'src/sandbox/linux/bubblewrap-executor.ts#probeBwrapNamespace': [
		1,
		NOT_WINDOWS,
	],
	'src/sandbox/linux/bubblewrap-executor.ts#probeBwrap': [1, NOT_WINDOWS],
	'src/sandbox/macos/sandbox-exec-executor.ts#probeSandboxExec': [
		1,
		NOT_WINDOWS,
	],
	'src/utils/bun-compat.ts#bunSpawnSync': [2, 'its callers refresh'],
	'src/utils/sync-spawn-clock.ts#refreshSyncSpawnClock': [
		1,
		'this is the refresh',
	],
	'src/git/branch.ts#getChildProcessSpawnSync:alias': [
		1,
		'returned to the seam in this file',
	],
	'src/plan/auto-checkpoint.ts#<module>:alias': [
		1,
		'bound copy under the same name',
	],
	'src/mutation/engine.ts#<module>:alias': [1, 'default of the test seam'],
	'src/mutation/engine.ts#selectRunner:alias': [
		1,
		'compared, to see an injected seam',
	],
	'src/utils/bun-compat.ts#bunSpawnSync:alias': [1, 'checks that it exists'],
};

function functionName(call: ts.Node): string {
	for (let node = call.parent; node; node = node.parent) {
		if (ts.isFunctionDeclaration(node) && node.name) return node.name.text;
		if (
			(ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
			(ts.isVariableDeclaration(node.parent) ||
				ts.isPropertyAssignment(node.parent))
		) {
			return node.parent.name.getText();
		}
		if (ts.isMethodDeclaration(node)) return node.name.getText();
	}
	return '<module>';
}

/** Whether `node` has an `await` that starts before `end`. */
function awaitsBefore(node: ts.Node, end: number): boolean {
	if (ts.isFunctionLike(node) || node.pos >= end) return false;
	if (ts.isAwaitExpression(node)) return true;
	return ts.forEachChild(node, (child) => awaitsBefore(child, end)) ?? false;
}

/**
 * Whether the statement before the one that holds `call` is the refresh. A
 * function, a loop or an `await` in between runs the call later or again, and
 * an `if` without braces may run other work in its condition first.
 */
function isRefreshed(call: ts.Node): boolean {
	let node = call;
	while (node.parent) {
		const parent = node.parent;
		if (
			ts.isBlock(parent) ||
			ts.isSourceFile(parent) ||
			ts.isCaseOrDefaultClause(parent)
		) {
			const index = parent.statements.indexOf(node as ts.Statement);
			const previous = parent.statements[index - 1];
			return (
				previous?.getText() === 'refreshSyncSpawnClock();' &&
				!awaitsBefore(node, call.pos)
			);
		}
		if (
			ts.isFunctionLike(parent) ||
			ts.isIterationStatement(parent, false) ||
			ts.isIfStatement(parent)
		) {
			return false;
		}
		node = parent;
	}
	return false;
}

/**
 * Whether `node` takes a sync spawn function away from its names, so that a
 * call of it is not seen.
 */
function isAlias(node: ts.Node): boolean {
	if (ts.isElementAccessExpression(node)) {
		const key = node.argumentExpression;
		return ts.isStringLiteralLike(key) && SYNC_SPAWNS.has(key.text);
	}
	if (ts.isImportSpecifier(node) || ts.isBindingElement(node)) {
		const from = node.propertyName?.getText();
		return (
			from !== undefined &&
			SYNC_SPAWNS.has(from) &&
			!SYNC_SPAWNS.has(node.name.getText())
		);
	}
	const parent = node.parent;
	if (ts.isPropertyAccessExpression(node)) {
		if (!SYNC_SPAWNS.has(node.name.text)) return false;
	} else if (ts.isIdentifier(node)) {
		if (!SYNC_SPAWNS.has(node.text)) return false;
		// A declared name or a member name is not a use of the function.
		if ((parent as { name?: ts.Node }).name === node) return false;
		if (ts.isImportSpecifier(parent) || ts.isBindingElement(parent)) {
			return false;
		}
	} else {
		return false;
	}
	if (ts.isCallExpression(parent) && parent.expression === node) return false;
	if (ts.isTypeQueryNode(parent) || ts.isQualifiedName(parent)) return false;
	if (ts.isTypeOfExpression(parent)) return false;
	if (
		(ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)) &&
		parent.initializer === node
	) {
		return !SYNC_SPAWNS.has(parent.name.getText());
	}
	return true;
}

function unrefreshed(file: string, text: string): string[] {
	const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const visit = (node: ts.Node): void => {
		if (isAlias(node)) found.push(`${file}#${functionName(node)}:alias`);
		if (ts.isCallExpression(node)) {
			const callee = node.expression;
			const name = ts.isPropertyAccessExpression(callee)
				? callee.name.text
				: // `getChildProcessSpawnSync()(…)` spawns with the outer call.
					ts.isCallExpression(callee)
					? callee.expression.getText().replace(/^getChildProcess/, '')
					: callee.getText();
			if (
				(SYNC_SPAWNS.has(name) || name === 'SpawnSync') &&
				!isRefreshed(node)
			) {
				found.push(`${file}#${functionName(node)}`);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(tree);
	return found;
}

function sources(directory: string): string[] {
	return readdirSync(path.join(ROOT, directory), {
		withFileTypes: true,
	}).flatMap((entry) => {
		const relative = `${directory}/${entry.name}`;
		if (entry.isDirectory()) {
			return entry.name === '__tests__' ? [] : sources(relative);
		}
		return /(?<!\.test)\.ts$/.test(entry.name) ? [relative] : [];
	});
}

describe('synchronous spawns and the clock refresh (#4396)', () => {
	test('every call in src refreshes first or has a reason', () => {
		const counts: Record<string, number> = {};
		for (const file of sources('src')) {
			const text = readFileSync(path.join(ROOT, file), 'utf-8');
			for (const key of unrefreshed(file, text)) {
				counts[key] = (counts[key] ?? 0) + 1;
			}
		}
		const expected = Object.fromEntries(
			Object.entries(EXEMPT).map(([key, [count]]) => [key, count]),
		);
		expect(
			counts,
			'Call refreshSyncSpawnClock() directly before each sync spawn, as its own statement, or list the site with a reason in EXEMPT.',
		).toEqual(expected);
	}, 60_000);

	test('the scan sees a call without a refresh directly before it', () => {
		const text = `
			function bare() {
				execFileSync('git', [], { timeout: 1 });
			}
			function late() {
				refreshSyncSpawnClock();
				work();
				const r = child_process.spawnSync('git', [], { timeout: 1 });
			}
			function good() {
				refreshSyncSpawnClock();
				const r = _internals.spawnSync('git', [], { timeout: 1 }).trim();
			}
		`;
		expect(unrefreshed('x.ts', text)).toEqual(['x.ts#bare', 'x.ts#late']);
	});

	test.each([
		['an aliased import', "import { spawnSync as run } from 'x';"],
		['a renaming destructuring', 'const { execSync: run } = cp;'],
		['a local alias', 'const run = child_process.spawnSync;'],
		['a seam with a new name', 'const seam = { run: cp.execFileSync };'],
		['a passed function', 'use(spawnSync);'],
		['bracket access', "cp['spawnSync']('git');"],
		['call', 'spawnSync.call(cp);'],
		['apply', 'cp.spawnSync.apply(cp, []);'],
	])('the scan rejects %s', (_name, text) => {
		expect(unrefreshed('x.ts', text)).toEqual(['x.ts#<module>:alias']);
	});

	test.each([
		['a concise arrow', 'const run = () => spawnSync("git");'],
		['an unbraced loop', 'for (const f of files) spawnSync(f);'],
		['an await before it', 'const r = [await wait(), spawnSync("git")];'],
		['a switch case', 'switch (x) { case 1: spawnSync("git"); }'],
		['an unbraced if', 'if (slow()) spawnSync("git");'],
	])('the scan does not count a refresh before %s', (_name, statement) => {
		const text = `refreshSyncSpawnClock();\n${statement}`;

		expect(unrefreshed('x.ts', text)).toHaveLength(1);
	});

	test.each([
		['an await after it', 'const r = [spawnSync("git"), await wait()];'],
		[
			'an await in a nested function',
			'const r = [async () => await wait(), spawnSync("git")];',
		],
	])('the scan accepts a refresh before %s', (_name, statement) => {
		const text = `refreshSyncSpawnClock();\n${statement}`;

		expect(unrefreshed('x.ts', text)).toEqual([]);
	});

	test('the scan accepts a function kept under a spawn name', () => {
		const text = `
			import { spawnSync as nodeSpawnSync } from 'x';
			const seam = { spawnSync: nodeSpawnSync, execSync };
			const ok = typeof bun.spawnSync === 'function';
			let fn: typeof cp.spawnSync;
		`;

		expect(unrefreshed('x.ts', text)).toEqual([]);
	});
});
