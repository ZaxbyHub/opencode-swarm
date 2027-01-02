/**
 * Bun test preload: redirect the platform app-data/home roots for EVERY test so
 * the authenticated stage-B evidence boundary (issue #4240) never writes its
 * hive key or monotonic heads into a directory the production-store tripwire
 * captured as "real".
 *
 * The tripwire (tests/preload/prod-store-tripwire.ts) captures the platform
 * data dir with pristine env at ITS preload, then blocks read/mutate of that
 * captured dir. Suites that never wrote hive state before #4240 did not need to
 * redirect LOCALAPPDATA/XDG_DATA_HOME/HOME; now that gate-evidence, council,
 * lean, settlement, and recovery writers commit a user-scoped head beside the
 * workspace bytes, an un-redirected suite would trip on its first write (or on
 * the first read of a head another file created).
 *
 * This preload runs AFTER prod-store-tripwire in bunfig.toml, so the tripwire
 * still captures the pristine dir and its guards still protect it. Every test's
 * hive/link resolution then lands in this per-process scratch dir, which is not
 * under the captured dir, so traffic passes through untouched. Per-suite
 * createIsolatedTestEnv() overrides and restores on top of this as before.
 *
 * The redirected set mirrors tests/helpers/isolated-test-env.ts ISOLATED_ENV_KEYS
 * so the isolation contract is identical to the per-suite helper.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeAfterTests } from '../helpers/temp-cleanup';

const REDIRECT_KEYS = [
	'XDG_CONFIG_HOME',
	'XDG_DATA_HOME',
	'XDG_CACHE_HOME',
	'APPDATA',
	'LOCALAPPDATA',
	'HOME',
	'USERPROFILE',
] as const;

const scratch = fs.realpathSync(
	fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-hive-env-')),
);

for (const key of REDIRECT_KEYS) {
	process.env[key] = scratch;
}

// #4240 FC-7: the redirected scratch dir is per-process; register it for removal
// so repeated test runs do not leak swarm-hive-env-* directories under tmpdir.
// process.on('exit') does NOT fire under `bun test` (see tests/helpers/temp-cleanup.ts),
// so this uses the same removeAfterTests queue that the project-db-cleanup preload
// drains in a global afterAll. Removal is best-effort and never fails the run.
removeAfterTests(scratch);
