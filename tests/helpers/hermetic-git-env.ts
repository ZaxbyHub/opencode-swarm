/**
 * Environment filter for tests that run git inside a fixture repository.
 *
 * With GIT_DIR (or a sibling variable) inherited, for example from a git hook,
 * every fixture `git init` / `commit` / `checkout` exits 0 but acts on the
 * repository the variable names. Delete the keys; an empty value is not unset.
 *
 * Stripping GIT_CONFIG_COUNT also drops `.env.test`. A fixture that commits and
 * is deleted by a delete that throws must set maintenance.auto=false in its repo
 * config; a local bare push target needs receive.autogc=false.
 */

/**
 * Inherited variables that would redirect git away from the fixture repo or
 * inject config the fixture did not write.
 */
const STRIPPED_GIT_ENV = new Set([
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_INDEX_FILE',
	'GIT_COMMON_DIR',
	'GIT_OBJECT_DIRECTORY',
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_NAMESPACE',
	'GIT_CEILING_DIRECTORIES',
	'GIT_CONFIG_PARAMETERS',
	'GIT_CONFIG_COUNT',
]);
/** `git -c`-style env config pairs: GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n>. */
const STRIPPED_GIT_CONFIG_PAIR = /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/;

export function isStrippedGitEnvName(name: string): boolean {
	// Windows env names are case-insensitive: compare upper-cased.
	const upper = name.toUpperCase();
	return STRIPPED_GIT_ENV.has(upper) || STRIPPED_GIT_CONFIG_PAIR.test(upper);
}

/** Copy of process.env without the variables that redirect git. */
export function envWithoutGitRedirects(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!isStrippedGitEnvName(key)) env[key] = value;
	}
	return env;
}
