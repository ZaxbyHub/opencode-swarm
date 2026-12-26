/**
 * Environment for a spawned `src/cli/index.ts` child process.
 *
 * A child inherits the parent's environment, so without this a CLI test's
 * child resolves every path it was not explicitly handed from the developer's
 * real HOME / XDG roots. This pins HOME, USERPROFILE, the XDG roots, and the
 * Windows APPDATA roots to one short throwaway directory per test process;
 * the caller's overrides (usually XDG_CONFIG_HOME / XDG_CACHE_HOME pointing
 * at the test's own fixture dir) still win. OPENCODE_CONFIG_DIR is never
 * inherited: it names the host config the CLI rewrites.
 *
 * The directory comes from canonicalMkdtemp (short, under os.tmpdir()), so the
 * child's home is never longer than the fixture paths it is asked to manage,
 * and it is removed when the test run ends.
 */
import { join } from 'node:path';
import { removeAfterTests } from './temp-cleanup';
import { canonicalMkdtemp } from './tmpdir';

// Windows variable names ignore case, but a spread copy of `process.env` does
// not, so a differently cased inherited key would survive beside ours.
const WIN32_OWNED_KEYS = new Set([
	'OPENCODE_CONFIG_DIR',
	'HOME',
	'USERPROFILE',
	'XDG_CONFIG_HOME',
	'XDG_CACHE_HOME',
	'XDG_DATA_HOME',
	'APPDATA',
	'LOCALAPPDATA',
]);

let childHome: string | undefined;

function getChildHome(): string {
	if (childHome === undefined) {
		const dir = canonicalMkdtemp('cli-home-');
		childHome = dir;
		removeAfterTests(dir);
	}
	return childHome;
}

export function cliChildEnv(
	overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
	const home = getChildHome();
	const inherited = { ...process.env };
	delete inherited.OPENCODE_CONFIG_DIR;
	if (process.platform === 'win32') {
		for (const key of Object.keys(inherited)) {
			if (WIN32_OWNED_KEYS.has(key.toUpperCase())) delete inherited[key];
		}
	}
	return {
		...inherited,
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: join(home, '.config'),
		XDG_CACHE_HOME: join(home, '.cache'),
		XDG_DATA_HOME: join(home, '.local', 'share'),
		APPDATA: join(home, 'AppData', 'Roaming'),
		LOCALAPPDATA: join(home, 'AppData', 'Local'),
		...overrides,
	};
}
