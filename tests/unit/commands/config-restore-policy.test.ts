import { describe, expect, test } from 'bun:test';
import type { CommandEntry } from '../../../src/commands/registry.js';
import {
	COMMAND_REGISTRY,
	resolveCommand,
} from '../../../src/commands/registry.js';
import {
	classifySwarmCommandChatFallbackUse,
	classifySwarmCommandToolUse,
	HUMAN_ONLY_SWARM_COMMANDS,
} from '../../../src/commands/tool-policy.js';

describe('config restore command policy (issue #3928 AC1)', () => {
	test('registers restore as an argument-taking, human-only config subcommand', () => {
		const registry = COMMAND_REGISTRY as unknown as Record<
			string,
			CommandEntry
		>;
		const entry = registry['config restore'];

		expect(entry).toBeDefined();
		expect(entry?.category).toBe('config');
		expect(entry?.subcommandOf).toBe('config');
		expect(entry?.toolPolicy).toBe('human-only');
		expect(entry?.toolNoArgs).toBeUndefined();
		expect(entry?.args).toBe('<config-backup-<digits>.json>');
		expect(HUMAN_ONLY_SWARM_COMMANDS.has('config restore')).toBe(true);

		const resolved = resolveCommand([
			'config',
			'restore',
			'config-backup-123456.json',
		]);
		expect(resolved?.key).toBe('config restore');
		expect(resolved?.remainingArgs).toEqual(['config-backup-123456.json']);
		if (!resolved) throw new Error('config restore did not resolve');

		const toolPolicy = classifySwarmCommandToolUse(resolved);
		expect(toolPolicy.allowed).toBe(false);
		if (toolPolicy.allowed === false) {
			expect(toolPolicy.message).toContain('human-only');
		}
		expect(classifySwarmCommandChatFallbackUse(resolved).allowed).toBe(true);
	});
});
