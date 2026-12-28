/**
 * #4220 AC4: the CLI refuses human-only and restricted commands from a process
 * that carries an agent mark, even with a TTY or the operator override.
 *
 * Marks: `SWARM_AGENT_SHELL` (set by the plugin; presence counts, also when
 * empty) and a non-empty `OPENCODE_SESSION_ID` (set by an OpenCode v2 host).
 * The handler's effect on a fixture proves whether it ran. The mark-refusal
 * rows are red at base and green after the fix; the other rows are green both
 * ways.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { run } from '../../../src/cli/index.js';
import { COMMAND_REGISTRY } from '../../../src/commands/registry.js';
import {
	type ConfigRestoreFixture,
	createConfigRestoreFixture,
	validConfigContent,
} from '../../helpers/config-restore-fixture';

const VARS = [
	'SWARM_AGENT_SHELL',
	'OPENCODE_SESSION_ID',
	'SWARM_ALLOW_HUMAN_ONLY_CLI',
] as const;

interface Setup {
	mark?: string;
	session?: string;
	tty?: boolean;
	override?: boolean;
}

interface Target {
	name: string;
	policy: 'human-only' | 'restricted';
	key: keyof typeof COMMAND_REGISTRY;
	/** Prepare the fixture; return argv and a probe for "the handler ran". */
	arrange(fixture: ConfigRestoreFixture): {
		argv: string[];
		ran(): boolean;
	};
}

const TARGETS: Target[] = [
	{
		name: 'config restore',
		policy: 'human-only',
		key: 'config restore',
		arrange(fixture) {
			const before = validConfigContent({ max_iterations: 5 });
			fixture.writeProjectConfig(before);
			const backup = fixture.writeBackup();
			return {
				argv: ['config', 'restore', path.basename(backup)],
				ran: () => readFileSync(fixture.projectConfigPath, 'utf8') !== before,
			};
		},
	},
	{
		name: 'reset --confirm',
		policy: 'restricted',
		key: 'reset',
		arrange(fixture) {
			const sentinel = path.join(fixture.swarmDir, 'plan.md');
			writeFileSync(sentinel, '# sentinel\n', 'utf8');
			return {
				argv: ['reset', '--confirm'],
				ran: () => !existsSync(sentinel),
			};
		},
	},
];

const REFUSED: [string, Setup][] = [
	['mark+override', { mark: '1', override: true }],
	['mark+tty', { mark: '1', tty: true }],
	['mark+tty+override', { mark: '1', tty: true, override: true }],
	['session+override', { session: 'ses_x', override: true }],
	['session+tty', { session: 'ses_x', tty: true }],
	['session+tty+override', { session: 'ses_x', tty: true, override: true }],
	['empty-mark+tty+override', { mark: '', tty: true, override: true }],
	['mark-only', { mark: '1' }],
	['session-only', { session: 'ses_x' }],
];

const RUNS: [string, Setup][] = [
	['no-mark+override', { override: true }],
	['no-mark+tty', { tty: true }],
	['empty-session+tty', { session: '', tty: true }],
	['empty-session+override', { session: '', override: true }],
];

const saved = new Map<string, string | undefined>();
let ttyDescriptor: PropertyDescriptor | undefined;
let originalCwd = '';
let fixture: ConfigRestoreFixture;

beforeEach(() => {
	for (const name of VARS) {
		saved.set(name, process.env[name]);
		delete process.env[name];
	}
	ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
	originalCwd = process.cwd();
	fixture = createConfigRestoreFixture();
	process.chdir(fixture.directory);
});

afterEach(() => {
	process.chdir(originalCwd);
	if (ttyDescriptor) {
		Object.defineProperty(process.stdout, 'isTTY', ttyDescriptor);
	} else {
		delete (process.stdout as { isTTY?: boolean }).isTTY;
	}
	for (const name of VARS) {
		const value = saved.get(name);
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fixture.cleanup();
});

async function invoke(argv: string[], setup: Setup) {
	if (setup.mark !== undefined) process.env.SWARM_AGENT_SHELL = setup.mark;
	if (setup.session !== undefined) {
		process.env.OPENCODE_SESSION_ID = setup.session;
	}
	if (setup.override) process.env.SWARM_ALLOW_HUMAN_ONLY_CLI = '1';
	Object.defineProperty(process.stdout, 'isTTY', {
		configurable: true,
		enumerable: true,
		writable: true,
		value: setup.tty === true,
	});
	const log = console.log;
	const error = console.error;
	const stderr: string[] = [];
	console.log = () => {};
	console.error = (...values: unknown[]) => {
		stderr.push(values.map(String).join(' '));
	};
	try {
		return { code: await run(argv), stderr: stderr.join('\n') };
	} finally {
		console.log = log;
		console.error = error;
	}
}

for (const target of TARGETS) {
	describe(`#4220 AC4 CLI ${target.name}`, () => {
		test('the registry policy is the one this row stands for', () => {
			const entry = COMMAND_REGISTRY[target.key] as { toolPolicy?: string };
			expect(entry.toolPolicy).toBe(target.policy);
		});

		for (const [id, setup] of REFUSED) {
			test(`${id} is refused and the handler does not run`, async () => {
				const probe = target.arrange(fixture);
				const { code, stderr } = await invoke(probe.argv, setup);
				// An empty mark must really be present, or the row tests nothing.
				if (setup.mark === '') {
					expect('SWARM_AGENT_SHELL' in process.env).toBe(true);
				}
				const got = {
					code,
					ran: probe.ran(),
					namesOverride: stderr.includes('SWARM_ALLOW_HUMAN_ONLY_CLI'),
					separateTerminal: /separate terminal/i.test(stderr),
				};
				const want = {
					code: 1,
					ran: false,
					namesOverride: false,
					separateTerminal: true,
				};
				const row = `${target.name}/${id}`;
				const verdict =
					JSON.stringify(got) === JSON.stringify(want)
						? `AC4 REFUSED ${row}`
						: `AC4 NOT REFUSED ${row}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`;
				expect(verdict).toBe(`AC4 REFUSED ${row}`);
			});
		}

		for (const [id, setup] of RUNS) {
			test(`${id} runs the handler`, async () => {
				const probe = target.arrange(fixture);
				const { code } = await invoke(probe.argv, setup);
				expect({ code, ran: probe.ran() }).toEqual({ code: 0, ran: true });
			});
		}

		test('no mark, no TTY, no override is refused', async () => {
			const probe = target.arrange(fixture);
			const { code, stderr } = await invoke(probe.argv, {});
			expect({ code, ran: probe.ran() }).toEqual({ code: 1, ran: false });
			expect(stderr).toContain('Refusing to run');
		});
	});
}

describe('#4220 AC4 CLI read-only command', () => {
	for (const [id, setup] of [
		['mark', { mark: '1' }],
		['session', { session: 'ses_x' }],
	] as [string, Setup][]) {
		test(`status runs with the ${id}`, async () => {
			const { code, stderr } = await invoke(['status'], setup);
			expect(code).toBe(0);
			expect(stderr).not.toContain('Refusing to run');
		});
	}
});
