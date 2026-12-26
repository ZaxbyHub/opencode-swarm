import { describe, expect, test } from 'bun:test';
import { cliChildEnv } from '../../helpers/cli-child-env';

describe('cliChildEnv', () => {
	test('does not inherit OPENCODE_CONFIG_DIR, but passes an override', () => {
		const original = process.env.OPENCODE_CONFIG_DIR;
		process.env.OPENCODE_CONFIG_DIR = 'inherited-host-config';
		try {
			expect('OPENCODE_CONFIG_DIR' in cliChildEnv()).toBe(false);
			expect(
				cliChildEnv({ OPENCODE_CONFIG_DIR: 'fixture' }).OPENCODE_CONFIG_DIR,
			).toBe('fixture');
		} finally {
			if (original === undefined) delete process.env.OPENCODE_CONFIG_DIR;
			else process.env.OPENCODE_CONFIG_DIR = original;
		}
	});

	test.skipIf(process.platform !== 'win32')(
		'drops an inherited OPENCODE_CONFIG_DIR in any case on Windows',
		() => {
			const original = process.env.OPENCODE_CONFIG_DIR;
			delete process.env.OPENCODE_CONFIG_DIR;
			process.env.opencode_config_dir = 'inherited-host-config';
			try {
				const keys = Object.keys(cliChildEnv()).map((k) => k.toUpperCase());
				expect(keys).not.toContain('OPENCODE_CONFIG_DIR');
			} finally {
				delete process.env.opencode_config_dir;
				if (original !== undefined) process.env.OPENCODE_CONFIG_DIR = original;
			}
		},
	);
});
