import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolContext } from '@opencode-ai/plugin';
import { canonicalMkdtemp } from '../../tests/helpers/tmpdir.js';
import { _test_exports } from '../config/bundled-skills.js';
import { buildPluginToolObject } from './plugin-registration.js';

let root: string;
let pkgRoot: string;

beforeEach(() => {
	root = canonicalMkdtemp('plugin-registration-readiness-root-');
	pkgRoot = canonicalMkdtemp('plugin-registration-readiness-pkg-');
	// Staged-layout shape: no .opencode/skills/<slug> source tree.
	fs.mkdirSync(path.join(pkgRoot, 'dist'), { recursive: true });
	_test_exports.resetBundledProjectSkillSyncCache();
});

afterEach(() => {
	_test_exports.resetBundledProjectSkillSyncCache();
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(pkgRoot, { recursive: true, force: true });
});

describe('buildPluginToolObject forwards packageRoot to swarm_command', () => {
	test('an incomplete install refuses pr-review instead of emitting [MODE:', async () => {
		const tools = buildPluginToolObject(
			{},
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			() => 'architect',
			undefined,
			pkgRoot,
		);
		const text = String(
			await tools.swarm_command.execute(
				{
					command: 'pr-review',
					args: [
						'https://github.com/owner/repo/pull/7',
						'--release-head',
						'b'.repeat(40),
					],
				},
				{
					directory: root,
					sessionID: 's1',
				} as unknown as ToolContext,
			),
		);
		expect(text).not.toContain('[MODE:');
		expect(text).toContain('unavailable in this installation');
	}, 30_000);
});
