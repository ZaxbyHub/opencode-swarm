/**
 * ensure-bundled-workflows-ready: registry-level readiness gate, table-driven.
 *
 * Every bundled-mode command wired in src/commands/registry.ts must refuse
 * (no `[MODE:` signal, exitCode 1) when its OWN workflow is not readable, and
 * the refusal must name that command's exact slug — so swapping or dropping a
 * slug in any single wiring fails exactly one row here. The refusal wording
 * for each non-ready status (source-missing / restore-failed / timeout /
 * sync-busy) is pinned end-to-end through executeSwarmCommand.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { executeSwarmCommand } from '../../../src/commands/command-dispatch';
import {
	COMMAND_REGISTRY,
	resolveCommand,
} from '../../../src/commands/registry';
import {
	_test_exports,
	BUNDLED_PROJECT_SKILLS,
	type BundledProjectSkill,
	_internals as bundledInternals,
	syncBundledProjectSkillsIfMissingAsync,
} from '../../../src/config/bundled-skills';
import { canonicalMkdtemp } from '../../helpers/tmpdir.js';

const PR_URL = 'https://github.com/owner/repo/pull/7';
const HEAD_SHA = 'a'.repeat(40);

/** [label, command tokens, expected bundled slug, extra context]. */
const MODE_COMMANDS: Array<{
	label: string;
	tokens: string[];
	slug: BundledProjectSkill;
	activeAgentName?: string;
}> = [
	{ label: 'clarify', tokens: ['clarify', 'x'], slug: 'clarify-spec' },
	{ label: 'specify', tokens: ['specify', 'x'], slug: 'specify' },
	{ label: 'brainstorm', tokens: ['brainstorm', 'x'], slug: 'brainstorm' },
	{ label: 'loop', tokens: ['loop', 'x'], slug: 'loop' },
	{ label: 'council', tokens: ['council', 'x'], slug: 'council' },
	{
		label: 'pr-review',
		tokens: ['pr-review', PR_URL],
		slug: 'swarm-pr-review',
	},
	{
		label: 'pr-review --release-head',
		tokens: ['pr-review', PR_URL, '--release-head', HEAD_SHA],
		slug: 'swarm-pr-review',
		activeAgentName: 'architect',
	},
	{ label: 'pr-feedback', tokens: ['pr-feedback'], slug: 'swarm-pr-feedback' },
	{
		label: 'ci-monitor',
		tokens: ['ci-monitor', '7'],
		slug: 'swarm-ci-monitor',
	},
	{ label: 'deep-dive', tokens: ['deep-dive', 'src'], slug: 'deep-dive' },
	{
		label: 'deep-research',
		tokens: ['deep-research', 'q'],
		slug: 'deep-research',
	},
	{
		label: 'codebase-review',
		tokens: ['codebase-review'],
		slug: 'codebase-review-swarm',
	},
	{ label: 'design-docs', tokens: ['design-docs', 'x'], slug: 'design-docs' },
	{ label: 'issue', tokens: ['issue', '7'], slug: 'issue-ingest' },
];

let root: string;
let pkgRoot: string;
const realSync = bundledInternals.sync;
const realBudget = bundledInternals.readinessBudgetMs;

function writeStaticSkill(slug: string): void {
	const dir = path.join(pkgRoot, '.opencode', 'skills', slug);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'SKILL.md'), `${slug} workflow\n`, 'utf-8');
}

async function run(
	tokens: string[],
	activeAgentName?: string,
): Promise<{ text: string; ok?: boolean; exitCode?: number }> {
	// Drive the registry handler directly so the structured CommandFailure
	// (ok/exitCode) is observable; the chat path unwraps it to text.
	const resolved = resolveCommand(tokens);
	if (!resolved) throw new Error(`unresolved command: ${tokens.join(' ')}`);
	const raw = await resolved.entry.handler({
		directory: root,
		args: resolved.remainingArgs,
		sessionID: 'registry-readiness',
		agents: {},
		packageRoot: pkgRoot,
		source: 'cli',
		activeAgentName,
	});
	return typeof raw === 'string' ? { text: raw } : raw;
}

beforeEach(() => {
	root = canonicalMkdtemp('mode-readiness-root-');
	pkgRoot = canonicalMkdtemp('mode-readiness-pkg-');
	fs.mkdirSync(path.join(root, '.swarm'), { recursive: true });
	// Staged-layout shape: dist present, no .opencode/skills source tree.
	fs.mkdirSync(path.join(pkgRoot, 'dist'), { recursive: true });
	_test_exports.resetBundledProjectSkillSyncCache();
});

afterEach(() => {
	bundledInternals.sync = realSync;
	bundledInternals.readinessBudgetMs = realBudget;
	_test_exports.resetBundledProjectSkillSyncCache();
	fs.rmSync(root, { recursive: true, force: true });
	fs.rmSync(pkgRoot, { recursive: true, force: true });
});

describe('every bundled-mode command refuses on an incomplete install and names its own slug', () => {
	test('table covers 13 distinct commands and only real bundled slugs', () => {
		expect(new Set(MODE_COMMANDS.map((c) => c.tokens[0])).size).toBe(13);
		expect(MODE_COMMANDS).toHaveLength(14); // pr-review has two branches
		for (const c of MODE_COMMANDS) {
			expect(BUNDLED_PROJECT_SKILLS).toContain(c.slug);
		}
	});

	test('table is pinned to COMMAND_REGISTRY: every registry command wired through the gated mode helpers is a table row, and vice versa', () => {
		// A registry entry is a bundled-mode command iff its handler routes
		// through one of the two gated helpers. Deriving the set from the
		// registry itself means a newly wired mode command with no table row
		// (an ungated-by-test slug) fails here.
		const fromRegistry = Object.entries(COMMAND_REGISTRY)
			.filter(([, entry]) =>
				/handleModeCommandWithBundledSkills|handlePrFeedbackCommandWithTransition/.test(
					String((entry as { handler: unknown }).handler),
				),
			)
			.map(([key]) => key)
			.sort();
		const fromTable = [
			...new Set(MODE_COMMANDS.map((c) => c.tokens[0])),
		].sort();
		expect(fromRegistry.length).toBeGreaterThan(0);
		expect(fromTable).toEqual(fromRegistry);
	});

	for (const c of MODE_COMMANDS) {
		test(`${c.label}: source-missing refusal names '${c.slug}', no [MODE: signal, exitCode 1`, async () => {
			const result = await run(c.tokens, c.activeAgentName);
			expect(result.text).not.toContain('[MODE:');
			expect(result.ok).toBe(false);
			expect(result.exitCode).toBe(1);
			expect(result.text).toContain(
				`Bundled workflow '${c.slug}' is unavailable`,
			);
			expect(result.text).toContain(`.swarm/bundled-skills/${c.slug}/SKILL.md`);
			expect(
				fs.existsSync(path.join(root, '.swarm', 'bundled-skills', c.slug)),
			).toBe(false);
		}, 30_000);
	}

	test('a command whose own slug is present but a different slug is absent still passes the gate for itself', async () => {
		// Pins slug specificity from the other direction: with ONLY 'specify'
		// available, specify enters its mode while loop refuses naming 'loop'.
		writeStaticSkill('specify');
		const ok = await run(['specify', 'x']);
		expect(ok.text.startsWith('[MODE: SPECIFY]')).toBe(true);
		const refused = await run(['loop', 'x']);
		expect(refused.text).toContain("Bundled workflow 'loop'");
		expect(refused.text).not.toContain('[MODE:');
	}, 30_000);
});

describe('chat path unwraps the same refusal text', () => {
	test('executeSwarmCommand returns the refusal text without a MODE signal', async () => {
		const direct = await run(['specify', 'x']);
		const chat = await executeSwarmCommand({
			directory: root,
			agents: {},
			sessionID: 'registry-readiness-chat',
			tokens: ['specify', 'x'],
			packageRoot: pkgRoot,
		});
		expect(chat.text).toBe(direct.text);
		expect(chat.text).not.toContain('[MODE:');
	}, 30_000);
});

describe('refusal wording is distinct per cause (end to end)', () => {
	function destPath(slug: string): string {
		return path.join(root, '.swarm', 'bundled-skills', slug, 'SKILL.md');
	}

	test('restore-failed: source present, destination malformed', async () => {
		writeStaticSkill('specify');
		await syncBundledProjectSkillsIfMissingAsync(root, pkgRoot, true);
		fs.rmSync(destPath('specify'), { force: true });
		fs.mkdirSync(destPath('specify'), { recursive: true });
		const result = await run(['specify', 'x']);
		expect(result.exitCode).toBe(1);
		expect(result.text).not.toContain('[MODE:');
		expect(result.text).toContain('could not be restored to');
		expect(result.text).toContain('the copy failed');
		expect(result.text).not.toContain('readiness budget');
		expect(result.text).not.toContain('does not carry its source tree');
	}, 30_000);

	test('timeout: the resync outlives the readiness budget', async () => {
		writeStaticSkill('specify');
		// A directory at SKILL.md defeats the command's own backstop sync, so
		// the readiness resync (the injected one) is what runs.
		fs.mkdirSync(destPath('specify'), { recursive: true });
		bundledInternals.sync = () => new Promise<void>(() => undefined);
		bundledInternals.readinessBudgetMs = 20;
		const result = await run(['specify', 'x']);
		expect(result.exitCode).toBe(1);
		expect(result.text).not.toContain('[MODE:');
		expect(result.text).toContain('readiness budget');
		expect(result.text).not.toContain('the copy failed');
		expect(result.text).not.toContain('does not carry its source tree');
	}, 30_000);

	test('unexpected resync rejection maps to restore-failed text, not timeout', async () => {
		writeStaticSkill('specify');
		// A directory at SKILL.md defeats the command's own backstop sync, so
		// the readiness resync (the injected one) is what runs.
		fs.mkdirSync(destPath('specify'), { recursive: true });
		bundledInternals.sync = () => Promise.reject(new Error('disk exploded'));
		const result = await run(['specify', 'x']);
		expect(result.exitCode).toBe(1);
		expect(result.text).toContain('the copy failed');
		expect(result.text).not.toContain('readiness budget');
	}, 30_000);

	test('sync-busy: the in-flight sync limit is reached', async () => {
		writeStaticSkill('specify');
		// Occupy every in-flight slot with syncs for other roots (never awaited
		// until the end) so this root has no sync to adopt.
		const others: string[] = [];
		const pending: Array<Promise<void>> = [];
		for (let i = 0; i < 64; i += 1) {
			const other = canonicalMkdtemp('mode-readiness-other-');
			others.push(other);
			pending.push(
				syncBundledProjectSkillsIfMissingAsync(other, pkgRoot, true),
			);
		}
		try {
			const result = await run(['specify', 'x']);
			expect(result.exitCode).toBe(1);
			expect(result.text).not.toContain('[MODE:');
			expect(result.text).toContain('too many bundled-skill syncs');
			expect(result.text).not.toContain('the copy failed');
		} finally {
			await Promise.all(pending);
			for (const other of others) {
				fs.rmSync(other, { recursive: true, force: true });
			}
		}
	}, 60_000);
});
