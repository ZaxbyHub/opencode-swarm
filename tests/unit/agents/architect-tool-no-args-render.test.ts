import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { getAgentConfigs } from '../../../src/agents';
import {
	COMMAND_REGISTRY,
	type CommandEntry,
} from '../../../src/commands/registry';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

/**
 * `config doctor` documents `--fix, -f` for humans (docs/commands.md, /swarm
 * help), but it is `toolNoArgs`: the swarm_command tool rejects any args, so
 * agents cannot pass `--fix`. The architect prompt must therefore not
 * advertise args for toolNoArgs commands.
 */
describe('architect prompt hides args for toolNoArgs commands', () => {
	let prevXdg: string | undefined;
	let cfgDir: string;

	beforeEach(() => {
		prevXdg = process.env.XDG_CONFIG_HOME;
		cfgDir = canonicalMkdtemp('swarm-toolnoargs-render-');
		mkdirSync(join(cfgDir, 'opencode', 'opencode-swarm'), { recursive: true });
		process.env.XDG_CONFIG_HOME = cfgDir;
	});

	afterEach(() => {
		if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
		else process.env.XDG_CONFIG_HOME = prevXdg;
		rmSync(cfgDir, { recursive: true, force: true });
	});

	test('config doctor documents --fix but is not agent-arg-capable', () => {
		const entry = COMMAND_REGISTRY['config doctor'] as CommandEntry;
		expect(entry.args).toBe(
			'--fix, -f, --integrity, --quarantine-residue, --rollback-residue-quarantine[=<batch>] (none available through swarm_command; run the CLI)',
		);
		expect(entry.toolNoArgs).toBe(true);
	});

	test('rendered architect prompt lists config doctor without its args', () => {
		const prompt = getAgentConfigs({}).architect?.prompt;
		expect(typeof prompt).toBe('string');
		const text = prompt as string;
		expect(text).toContain('`/swarm config doctor`');
		expect(text).not.toContain('Args: --fix');
	});

	test('no other toolNoArgs command advertises args in the prompt', () => {
		const text = getAgentConfigs({}).architect?.prompt as string;
		for (const [name, raw] of Object.entries(COMMAND_REGISTRY)) {
			const entry = raw as CommandEntry;
			if (entry.toolNoArgs === true && entry.args) {
				expect(text, name).not.toContain(`Args: ${entry.args}`);
			}
		}
	});
});
