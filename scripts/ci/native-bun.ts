import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import type { ValidationOptions, validateRepository } from './repository-validation';
import { parseBunIdentities } from './windows-container/bun-identities';
import { parseBunCounts } from './windows-container/suite-receipts';

const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

// Match only Bun's single-file count block, never arbitrary bracketed text.
const count = '[1-9][0-9]{0,9}';
const terminalBlock = new RegExp(
	`(?:^|\\n)( {0,12}(?:0|${count}) pass\\n(?: {0,12}${count} skip\\n)?` +
	`(?: {0,12}${count} todo\\n)? {0,12}0 fail\\n(?: {0,12}${count} expect\\(\\) calls?\\n)?` +
	`Ran ${count} tests? across 1 file\\. \\[[0-9]{1,10}(?:\\.[0-9]{1,6})?(?:ms|s)\\])\\n?$`,
);

// The diagnostic reader keeps a bounded prefix. Independently retain only the
// terminal tail, never publish it and never substitute stdout for Bun stderr.
function terminal() {
	let tail = Buffer.alloc(0);
	let bytes = 0;
	return {
		push(chunk: Uint8Array) {
			bytes += chunk.byteLength;
			tail = Buffer.concat([tail, chunk.subarray(-4096)]).subarray(-4096);
		},
		counts: () => parseBunCounts(tail.toString('utf8')),
		proof() {
			// Drop a potentially partial first line. Only SGR and CRLF may
			// disappear; never persist surrounding logs, paths or free text.
			const text = tail.toString('utf8').replaceAll(/\x1b\[[0-9;]*m/g, '').replaceAll('\r\n', '\n');
			const footer = terminalBlock.exec(text);
			if (!footer || footer[1].length > 256 || (bytes > tail.length && !footer[0].startsWith('\n'))) return undefined;
			return { bytes, lines: footer[1] };
		},
	};
}

type Execution = {
	owner: string; surface: string; files: string[]; argv: string[]; cwd: string;
	startedAt: string; endedAt: string; exitCode: number; signal: null;
	reportSha256?: string; retry?: boolean;
	terminal?: { bytes: number; lines: string };
};

async function publish(name: string, xmlPath: string, stream: ReturnType<typeof terminal>, execution: Execution) {
	const temp = process.env.RUNNER_TEMP;
	if (!temp || !isAbsolute(temp) || basename(name) !== name) throw new Error('Invalid native evidence location');
	const dir = join(temp, 'native-bun');
	await mkdir(dir, { recursive: true });
	if (!(await lstat(dir)).isDirectory() || !(await lstat(xmlPath)).isFile()) throw new Error('Invalid native evidence path');
	const xml = await readFile(xmlPath);
	const counts = stream.counts();
	const blockers = new Set<string>();
	if (execution.retry) blockers.add('retry');
	const rows = parseBunIdentities(new TextDecoder('utf-8', { fatal: true }).decode(xml), counts,
		execution.files, execution.cwd, () => blockers.add('lossy'));
	for (const row of rows) {
		if (row.occurrence > 1) blockers.add('duplicate');
		if (row.status !== 'pass') blockers.add(row.status);
	}
	// This is observation, not approval. Even an empty blocker list requires
	// independent inventory, checkout, job and counterpart verification.
	let checkout: string | undefined;
	let tree: string | undefined;
	if (process.env.GITHUB_SHA) {
		const git = Bun.spawnSync(['git', 'rev-parse', 'HEAD', 'HEAD^{tree}'], { cwd: execution.cwd });
		[checkout, tree] = git.stdout.toString().trim().split(/\r?\n/);
		if (git.exitCode !== 0 || checkout !== process.env.GITHUB_SHA ||
			!/^[a-f0-9]{40}$/.test(checkout) || !/^[a-f0-9]{40}$/.test(tree)) {
			throw new Error('Native checkout mismatch');
		}
	}
	const payload = {
		checkout, tree,
		schemaVersion: 1, ...execution, platform: process.platform, arch: process.arch,
		bunVersion: Bun.version, bunRevision: Bun.revision, junitSha256: digest(xml),
		repository: process.env.GITHUB_REPOSITORY, event: process.env.GITHUB_EVENT_NAME,
		sha: process.env.GITHUB_SHA, workflow: process.env.GITHUB_WORKFLOW_REF,
		workflowSha: process.env.GITHUB_WORKFLOW_SHA, run: process.env.GITHUB_RUN_ID,
		attempt: process.env.GITHUB_RUN_ATTEMPT, job: process.env.GITHUB_JOB,
		counts, rows, lossless: !blockers.has('lossy'), blockers: [...blockers], end: true,
	};
	const sha256 = digest(JSON.stringify(payload));
	await writeFile(join(dir, `${name}.identity`), JSON.stringify({ payload, sha256 }), { flag: 'wx' });
}

export async function captureValidation(options: ValidationOptions, validate: typeof validateRepository) {
	const surface = options.surfaces?.[0];
	if (options.surfaces?.length !== 1 || (surface !== 'unit' && surface !== 'integration') ||
		options.testFiles?.length !== 1 || !options.reportPath) throw new Error('Expected one native test invocation');
	const dir = await mkdtemp(join(tmpdir(), 'swarm-native-'));
	try {
		const stream = terminal();
		const report = await validate({
			...options, bunJUnitDir: dir, onStderr: stream.push,
			nativeTerminalDigest(stderr) {
				const proof = stream.proof();
				return proof && digest(JSON.stringify([stderr, proof.bytes, proof.lines]));
			},
		});
		if (report.status !== 'passed' && report.status !== 'no_op') return report;
		const [row] = report.results;
		if (!report.reportPath || report.results.length !== 1 || row.surface !== surface || row.kind !== 'test' ||
			row.status !== 'passed' || row.signal !== null || row.exitCode !== 0 || !row.cleanedUp || !row.startedAt) {
			throw new Error('Incomplete native test execution');
		}
		const owner = relative(report.root, row.file).split(sep).join('/');
		if (owner !== options.testFiles[0].replace(/^\.\//, '') || owner.includes('\\') || owner.startsWith('../') || isAbsolute(owner)) {
			throw new Error('Unexpected native file');
		}
		const proof = stream.proof();
		if (!proof || row.nativeTerminalSha256 !== digest(JSON.stringify([row.stderr, proof.bytes, proof.lines]))) {
			throw new Error('Missing native terminal proof');
		}
		const raw = await readFile(report.reportPath);
		const saved = JSON.parse(raw.toString('utf8'));
		const attempts = saved.results[0].attempts;
		const expected = { ...report, results: [{ ...row, attempts }] };
		if (!raw.equals(Buffer.from(`${JSON.stringify(expected, null, 2)}\n`))) {
			throw new Error('Native validation report changed before identity publication');
		}
		const retry = Boolean(attempts?.length) || process.env.SWARM_NATIVE_RETRY === '1';
		await publish(basename(report.reportPath), join(dir, '0.xml'), stream, {
			owner, surface, files: [owner], argv: row.argv, cwd: row.cwd,
			startedAt: row.startedAt, endedAt: row.endedAt, exitCode: row.exitCode, signal: row.signal,
			reportSha256: digest(raw), retry, terminal: proof,
		});
		return report;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

// Keep the original command as argv (including --smol and timeout), adding
// only the file reporter. Never run an extra test for evidence.
async function runCheck([surface, ...argv]: string[]) {
	const test = argv.indexOf('test');
	const targets = argv.slice(test + 1, -2).map(file => file.replace(/^\.\//, ''));
	if (argv[0] !== 'bun' || !(test === 1 || (test === 2 && argv[1] === '--smol')) ||
		argv.at(-2) !== '--timeout' || !/^\d+$/.test(argv.at(-1) ?? '') || !targets.length ||
		!['security', 'smoke', 'php-validation', 'guidance', 'automount'].includes(surface) ||
		targets.some(file => !/^tests\/[\w./-]+$/.test(file) || file.includes('..'))) {
		throw new Error('Unexpected native Bun check');
	}
	const patterns = targets.map(file => file.endsWith('.test.ts') ? file : `${file}/*.test.ts`);
	const inventory = Bun.spawnSync(['git', 'ls-files', '-z', '--', ...patterns]);
	const files = new TextDecoder('utf-8', { fatal: true }).decode(inventory.stdout).split('\0').filter(Boolean);
	if (inventory.exitCode !== 0 || !files.length || files.some(file => file.includes('\\'))) {
		throw new Error('Missing or ambiguous tracked Bun inventory');
	}
	const id = surface === 'php-validation' ? targets[0] : `${surface}-tests`;
	const dir = await mkdtemp(join(tmpdir(), 'swarm-native-'));
	try {
		const xml = join(dir, 'check.xml');
		argv.push('--reporter=junit', `--reporter-outfile=${xml.replaceAll('\\', '/')}`);
		const stream = terminal();
		const startedAt = new Date().toISOString();
		const child = Bun.spawn(argv, { stdout: 'inherit', stderr: 'pipe', stdin: 'inherit' });
		for await (const chunk of child.stderr) {
			stream.push(chunk);
			process.stderr.write(chunk);
		}
		const exitCode = await child.exited;
		if (exitCode !== 0 || child.signalCode) return exitCode || 1;
		await publish(basename(id), xml, stream, {
			owner: `surface:${surface}/${id}`, surface, argv, files, cwd: process.cwd(),
			startedAt, endedAt: new Date().toISOString(), exitCode, signal: null,
		});
		return 0;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

if (import.meta.main) process.exitCode = await runCheck(process.argv.slice(2));
