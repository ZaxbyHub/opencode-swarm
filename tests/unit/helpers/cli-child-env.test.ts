import { describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { cliChildEnv } from '../../helpers/cli-child-env';

const REDIRECTS: Record<string, string[]> = {
	HOME: [],
	USERPROFILE: [],
	XDG_CONFIG_HOME: ['.config'],
	XDG_CACHE_HOME: ['.cache'],
	XDG_DATA_HOME: ['.local', 'share'],
	APPDATA: ['AppData', 'Roaming'],
	LOCALAPPDATA: ['AppData', 'Local'],
};

describe('cliChildEnv', () => {
	test('puts every redirect under one throwaway home', () => {
		const env = cliChildEnv();
		const home = env.HOME as string;

		expect(basename(home)).toStartWith('cli-home-');
		expect(dirname(home)).toBe(realpathSync(tmpdir()));
		expect(home).not.toBe(homedir());
		for (const [key, parts] of Object.entries(REDIRECTS)) {
			expect(env[key]).toBe(join(home, ...parts));
		}
	});

	test('lets an override win over every redirect', () => {
		for (const key of Object.keys(REDIRECTS)) {
			expect(cliChildEnv({ [key]: 'fixture' })[key]).toBe('fixture');
		}
	});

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
		'drops an inherited owned key in any case on Windows',
		() => {
			for (const key of ['OPENCODE_CONFIG_DIR', ...Object.keys(REDIRECTS)]) {
				const original = process.env[key];
				const lower = key.toLowerCase();
				delete process.env[key];
				process.env[lower] = 'inherited';
				try {
					const found = Object.keys(cliChildEnv()).filter(
						(k) => k.toUpperCase() === key,
					);
					// Only the redirect itself is left; the config dir has none.
					expect(found).toEqual(key in REDIRECTS ? [key] : []);
				} finally {
					delete process.env[lower];
					if (original !== undefined) process.env[key] = original;
				}
			}
		},
	);
});
