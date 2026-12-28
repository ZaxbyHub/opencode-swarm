/**
 * generate-recurrence-table.sh (#4156): a second signal or a failed cleanup does
 * not lose the INTERRUPTED line, and a signal that arrives while the table is
 * published does not report it as incomplete. Stand-ins on PATH send the
 * signals to the generator, so no case depends on timing.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBash } from '../../helpers/bash';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

const SCRIPT = path
	.resolve(
		import.meta.dir,
		'../../../.opencode/skills/issue-tracer/scripts/generate-recurrence-table.sh',
	)
	.replaceAll('\\', '/');

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Sends TERM while the table is rendered; every other awk call is forwarded. */
const AWK_TERM = `case "$*" in *'print "| "'*) kill -TERM $PPID ;; esac
exec /usr/bin/awk "$@"`;

function generate(shims: Record<string, string>) {
	const dir = canonicalMkdtemp('p4156-signal-');
	roots.push(dir);
	fs.writeFileSync(path.join(dir, 'hits.tsv'), 'tree-digest: d\np\t1\ta.ts\n');
	fs.writeFileSync(path.join(dir, 'disp.tsv'), 'tree-digest: d\np\tFIX\tn\n');
	fs.mkdirSync(path.join(dir, 'bin'));
	for (const [name, body] of Object.entries(shims)) {
		const file = path.join(dir, 'bin', name);
		fs.writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`);
		fs.chmodSync(file, 0o755);
	}
	const p = Bun.spawnSync({
		cmd: [
			resolveBash(),
			'-c',
			'PATH="$PWD/bin:/usr/bin:/bin:$PATH"; export PATH; exec "$BASH" "$1" hits.tsv disp.tsv out',
			'late-signal',
			SCRIPT,
		],
		cwd: dir,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 30_000,
	});
	if (p.exitCode === null) throw new Error('the generator was killed');
	return {
		code: p.exitCode,
		stdout: p.stdout.toString(),
		stderr: p.stderr.toString(),
		files: fs.readdirSync(path.join(dir, 'out')),
	};
}

const INTERRUPTED =
	'generate-recurrence-table.sh: INTERRUPTED (TERM); output is incomplete';

describe('generate-recurrence-table.sh late signals', () => {
	test('a second signal during the cleanup keeps the message', () => {
		const result = generate({
			awk: AWK_TERM,
			rm: 'kill -HUP $PPID\nexec /bin/rm "$@"',
		});
		expect(result.stderr).toContain(INTERRUPTED);
		expect(result.code).toBe(130);
		expect(result.files).toEqual([]);
	}, 40_000);

	test('a failed cleanup keeps the message and the exit status', () => {
		const result = generate({ awk: AWK_TERM, rm: 'exit 1' });
		expect(result.stderr).toContain(INTERRUPTED);
		expect(result.code).toBe(130);
		expect(result.files).not.toContain('recurrence-table.md');
	}, 40_000);

	test('a signal during the publish does not report it as incomplete', () => {
		const result = generate({ mv: 'kill -TERM $PPID\nexec /bin/mv "$@"' });
		expect(result.stderr).not.toContain('INTERRUPTED');
		expect(result.stdout).toContain('RECURRENCE-TABLE: ok rows=1');
		expect(result.code).toBe(0);
		expect(result.files).toEqual(['recurrence-table.md']);
	}, 40_000);

	test('a failed publish still removes the temporary table', () => {
		const result = generate({ mv: 'echo "mv stand-in failed" >&2\nexit 1' });
		expect(result.stderr).toContain('mv stand-in failed');
		expect(result.code).toBe(1);
		expect(result.files).toEqual([]);
	}, 40_000);
});
