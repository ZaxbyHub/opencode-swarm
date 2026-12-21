/**
 * Issue #4234 side note (AC9): the CODER_SETTLEMENT_CLEAN_BASELINE_REQUIRED
 * refusal told the agent to "Commit or stash them". An agent obeyed and ran
 * `git stash` on the user's project. The refusal must tell the agent to stop
 * and ask the user, and must not ADVISE any state-changing git command.
 *
 * The permitted wording may name the commands only as a prohibition
 * ("never run git stash/reset/checkout/clean yourself"), so the pin is on
 * advice: a stash/reset/checkout/clean mention is acceptable only when a
 * negation ("never", "do not", "don't", "must not") immediately governs it. The error code itself is unchanged.
 *
 * Expected at base: "Commit or stash them before dispatching a coder" is
 * unconditional advice, and nothing tells the agent to stop or ask the user.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PluginConfig } from '../../../src/config';
import { createDelegationGateHook } from '../../../src/hooks/delegation-gate';
import { ensureAgentSession, resetSwarmState } from '../../../src/state';
import { writeApprovedPlan } from '../../helpers/approved-plan';
import { createSafeTestDir } from '../../helpers/safe-test-dir';

const config = {
	max_iterations: 5,
	qa_retry_limit: 3,
	inject_phase_reminders: true,
	hooks: { delegation_gate: true },
	worktree: { policy: 'disabled' },
} as PluginConfig;

const CODER_ARGS = {
	subagent_type: 'coder',
	task_id: '1.1',
	prompt:
		'TASK: 1.1\nFILE: src/feature.ts\nACCEPTANCE: feature is implemented and verified',
};

let directory = '';
let cleanup = (): void => {};

function git(...args: string[]): void {
	const r = spawnSync('git', ['-C', directory, ...args], {
		stdio: 'ignore',
		timeout: 10_000,
		windowsHide: true,
	});
	if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed`);
}

beforeEach(async () => {
	resetSwarmState();
	({ dir: directory, cleanup } = createSafeTestDir('baseline-refusal-4234-'));
	git('init');
	git('config', 'user.email', 'tests@example.com');
	git('config', 'user.name', 'Tests');
	git('config', 'commit.gpgsign', 'false');
	git('config', 'core.autocrlf', 'false');
	fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
	fs.writeFileSync(path.join(directory, 'src', 'feature.ts'), 'export {};\n');
	git('add', '.');
	git('commit', '-m', 'seed');
	fs.appendFileSync(
		path.join(directory, '.git', 'info', 'exclude'),
		'\n.swarm/\n',
	);
	await writeApprovedPlan(directory, [
		{ id: '1.1', files: ['src/feature.ts'] },
	]);
	ensureAgentSession('parent', 'architect', directory).currentTaskId = '1.1';
});

afterEach(() => {
	resetSwarmState();
	cleanup();
});

async function refusalMessage(): Promise<string> {
	fs.writeFileSync(path.join(directory, 'wip-note.md'), 'work in progress\n');
	const hook = createDelegationGateHook(config, directory);
	try {
		await hook.toolBefore(
			{ tool: 'Task', sessionID: 'parent', callID: 'dirty-call' },
			{ args: { ...CODER_ARGS } },
		);
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	return '';
}

/**
 * A negation exempts a mention only when it IMMEDIATELY governs the word
 * ("never run git stash", "do not use git reset", "never stash/reset"): the
 * text just before the match must end in negation + optional verb + optional
 * `git` + optional earlier members of the same slash/comma/or list. A negation
 * elsewhere in the sentence ("Never X, but do run git reset") does not exempt.
 */
const GOVERNING_NEGATION =
	/\b(never|not|don't|do not|must not)\s+(?:(?:run|use)\s+)?(?:git\s+)?(?:(?:stash|reset|checkout|clean)\s*(?:[/,]|,?\s+or)\s*)*$/i;

/** Mentions of a state-changing git word that are NOT inside a prohibition. */
function adviceMentions(message: string): string[] {
	const found: string[] = [];
	for (const sentence of message.split(/(?<=[.!?])\s+/)) {
		const re = /\b(stash|reset|checkout|clean)\b/gi;
		for (let m = re.exec(sentence); m !== null; m = re.exec(sentence)) {
			const before = sentence.slice(0, m.index);
			if (!GOVERNING_NEGATION.test(before))
				found.push(`${m[1]} in: ${sentence}`);
		}
	}
	return found;
}

describe('adviceMentions self-test (negation must govern the verb)', () => {
	test('a distant earlier negation does not exempt a later instruction', () => {
		const text =
			'Never run git stash yourself, but do run git reset --hard HEAD now.';
		const flagged = adviceMentions(text);
		expect(flagged).toHaveLength(1);
		expect(flagged[0]).toStartWith('reset in:');
	});

	test.each([
		'Never run git stash yourself.',
		"Do not use git reset on the user's tree.",
		"Don't git checkout anything.",
		'You must not run git clean.',
		'Never stash/reset/checkout/clean the tree.',
		'Do not stash, reset or clean.',
	])('a prohibition that governs the verb is exempt: %s', (text) => {
		expect(adviceMentions(text)).toEqual([]);
	});

	test.each([
		'Commit or stash them before dispatching.',
		'Run git stash and retry.',
		'Do not worry; just run git clean -fd.',
	])('plain advice is flagged: %s', (text) => {
		expect(adviceMentions(text).length).toBeGreaterThan(0);
	});
});

describe('dirty-baseline coder refusal wording (#4234 AC9)', () => {
	test('control: the refusal keeps its error code and names the dirty file', async () => {
		const message = await refusalMessage();
		expect(message).toContain('CODER_SETTLEMENT_CLEAN_BASELINE_REQUIRED');
		expect(message).toContain('wip-note.md');
	});

	test('does not advise stash, reset, checkout or clean', async () => {
		const message = await refusalMessage();
		expect(message).not.toBe('');
		expect(message).not.toMatch(/commit or stash/i);
		expect(adviceMentions(message)).toEqual([]);
	});

	test('tells the agent to stop and ask the user', async () => {
		const message = await refusalMessage();
		expect(message).toMatch(/\bstop\b/i);
		expect(message).toMatch(/\bask\b[^.]*\buser\b/i);
	});
});
