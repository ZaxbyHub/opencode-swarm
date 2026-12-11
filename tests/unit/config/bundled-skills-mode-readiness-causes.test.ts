/**
 * ensure-bundled-workflows-ready: distinct readiness causes and the
 * publish-SKILL.md-last guarantee for every slug.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import {
	_internals,
	_test_exports,
	ensureBundledWorkflowReady,
	syncBundledProjectSkillsIfMissingAsync,
} from '../../../src/config/bundled-skills';
import {
	clearDeferredWarnings,
	getDeferredWarnings,
} from '../../../src/services/warning-buffer';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

let root: string;
let pkgRoot: string;
const realSync = _internals.sync;
const realBudget = _internals.readinessBudgetMs;

function seedSource(slug: string, extras: string[] = []): void {
	const dir = path.join(pkgRoot, '.opencode', 'skills', slug);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'SKILL.md'), 'workflow\n', 'utf-8');
	for (const extra of extras) {
		fs.writeFileSync(path.join(dir, extra), 'x', 'utf-8');
	}
}

beforeEach(() => {
	root = canonicalMkdtemp('readiness-causes-root-');
	pkgRoot = canonicalMkdtemp('readiness-causes-pkg-');
	fs.mkdirSync(path.join(root, '.swarm'), { recursive: true });
	_test_exports.resetBundledProjectSkillSyncCache();
	clearDeferredWarnings();
});

afterEach(() => {
	_internals.sync = realSync;
	_internals.readinessBudgetMs = realBudget;
	_test_exports.resetBundledProjectSkillSyncCache();
	clearDeferredWarnings();
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(pkgRoot, { recursive: true, force: true });
});

function malformDestination(slug: string): void {
	fs.mkdirSync(path.join(root, '.swarm', 'bundled-skills', slug, 'SKILL.md'), {
		recursive: true,
	});
}

describe('ensureBundledWorkflowReady failure causes are distinguished and logged', () => {
	test('timer expiry reports timeout and records the budget advisory', async () => {
		seedSource('specify');
		malformDestination('specify');
		_internals.sync = () => new Promise<void>(() => undefined);
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
			10,
		);
		expect(readiness.status).toBe('timeout');
		expect(getDeferredWarnings().join('\n')).toContain('exceeded 10ms budget');
	}, 30_000);

	test('a non-timeout rejection reports restore-failed (not timeout) and logs the cause', async () => {
		seedSource('specify');
		malformDestination('specify');
		_internals.sync = () => Promise.reject(new Error('disk exploded'));
		const readiness = await ensureBundledWorkflowReady(
			root,
			pkgRoot,
			'specify',
		);
		expect(readiness.status).toBe('restore-failed');
		const warnings = getDeferredWarnings().join('\n');
		expect(warnings).toContain('disk exploded');
		expect(warnings).not.toContain('exceeded');
	}, 30_000);

	test('the in-flight sync cap reports sync-busy and skips the resync', async () => {
		seedSource('specify');
		const pending: Array<Promise<void>> = [];
		const others: string[] = [];
		for (let i = 0; i < 64; i += 1) {
			const other = canonicalMkdtemp('readiness-causes-other-');
			others.push(other);
			pending.push(
				syncBundledProjectSkillsIfMissingAsync(other, pkgRoot, true),
			);
		}
		let resyncCalls = 0;
		_internals.sync = (...args) => {
			resyncCalls += 1;
			return realSync(...args);
		};
		try {
			const readiness = await ensureBundledWorkflowReady(
				root,
				pkgRoot,
				'specify',
			);
			expect(readiness.status).toBe('sync-busy');
			expect(resyncCalls).toBe(0);
			expect(getDeferredWarnings().join('\n')).toContain(
				'in-flight sync limit',
			);
		} finally {
			await Promise.all(pending);
			for (const other of others) {
				fs.rmSync(other, { recursive: true, force: true });
			}
		}
	}, 60_000);
});

describe('SKILL.md is published last for every bundled slug', () => {
	test('a non-generated slug copies its sibling assets before SKILL.md', async () => {
		seedSource('specify', ['aaa.md', 'zzz.md']);
		const renamed: string[] = [];
		const realRename = fsp.rename;
		const spy = spyOn(fsp, 'rename').mockImplementation(((
			from: Parameters<typeof fsp.rename>[0],
			to: Parameters<typeof fsp.rename>[1],
		) => {
			renamed.push(path.basename(String(to)));
			return realRename(from, to);
		}) as typeof fsp.rename);
		try {
			await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
		} finally {
			spy.mockRestore();
		}
		expect(renamed).toEqual(['aaa.md', 'zzz.md', 'SKILL.md']);
	}, 30_000);
});
