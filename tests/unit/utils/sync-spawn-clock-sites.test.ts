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
 * refresh. Not seen: a seam under another name than the ones below.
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

/** Whether the statement before the one that holds `call` is the refresh. */
function isRefreshed(call: ts.Node): boolean {
	let node = call;
	while (node.parent) {
		const parent = node.parent;
		if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
			const index = parent.statements.indexOf(node as ts.Statement);
			const previous = parent.statements[index - 1];
			return previous?.getText() === 'refreshSyncSpawnClock();';
		}
		node = parent;
	}
	return false;
}

function unrefreshed(file: string, text: string): string[] {
	const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const found: string[] = [];
	const visit = (node: ts.Node): void => {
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
		expect(counts).toEqual(expected);
	});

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
});
