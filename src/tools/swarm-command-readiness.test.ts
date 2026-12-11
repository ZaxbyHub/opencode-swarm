import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin';
import { canonicalMkdtemp } from '../../tests/helpers/tmpdir.js';
import { _test_exports } from '../config/bundled-skills.js';
import { createSwarmCommandTool } from './swarm-command.js';

const PR_URL = 'https://github.com/owner/repo/pull/7';
const HEAD_SHA = 'b'.repeat(40);

let root: string;
let pkgRoot: string;

beforeEach(() => {
	root = canonicalMkdtemp('swarm-command-readiness-root-');
	pkgRoot = canonicalMkdtemp('swarm-command-readiness-pkg-');
	// Staged-layout shape: no .opencode/skills source tree.
	fs.mkdirSync(path.join(pkgRoot, 'dist'), { recursive: true });
	_test_exports.resetBundledProjectSkillSyncCache();
});

afterEach(() => {
	_test_exports.resetBundledProjectSkillSyncCache();
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(pkgRoot, { recursive: true, force: true });
});

function ctx(): ToolContext {
	return { directory: root, sessionID: 's1' } as unknown as ToolContext;
}

describe('swarm_command tool applies the bundled-workflow readiness gate', () => {
	const args = {
		command: 'pr-review',
		args: [PR_URL, '--release-head', HEAD_SHA],
	};

	test('with packageRoot threaded, an incomplete install refuses instead of emitting [MODE:', async () => {
		const tool = createSwarmCommandTool(
			{},
			undefined,
			undefined,
			undefined,
			undefined,
			() => 'architect',
			undefined,
			pkgRoot,
		);
		const text = String(await tool.execute(args, ctx()));
		expect(text).not.toContain('[MODE:');
		expect(text).toContain("Bundled workflow 'swarm-pr-review' is unavailable");
	}, 30_000);

	test('without packageRoot (direct-call fallback) the gate is skipped', async () => {
		const tool = createSwarmCommandTool(
			{},
			undefined,
			undefined,
			undefined,
			undefined,
			() => 'architect',
		);
		const text = String(await tool.execute(args, ctx()));
		// The gate is skipped, so the command proceeds past it (here it stops at
		// its own non-git-directory checkout preflight, not the readiness refusal).
		expect(text).not.toContain('Bundled workflow');
	}, 30_000);
});
