import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSurfaceItems, type ValidationSurface, validateRepository } from '../repository-validation';
import { redactSecrets } from '../../../src/memory/redaction';
import { assertShortNamePasses, probeShortNames, requiredShortNames } from './short-names';
import { parseBunIdentities } from './bun-identities';
import {
	assertNativeWindowsHost,
	assertNativeWindowsResult,
	parseBunRowCounts,
	partitionFiles,
	verifyReceipts,
	WINDOWS_CI_MAX_OUTPUT_BYTES,
} from './suite-receipts';

const root = process.cwd();
const unitFile = /^(?:src\/|tests\/(?:(?:unit|adversarial|architect|cli|tools|helpers)\/|[^/]+\.test\.ts$))/;
const integrationFile = /^(?:tests\/integration\/|test\/)/;
const shardCount = 6;
const shortRows: ReturnType<typeof parseBunIdentities> = [];
let evidenceLines = 0;
const evidence = createHash('sha256');

// Bind every preceding UTF-8 JSONL record (including batch summaries) to the lane footer.
function emitEvidence(record: object): void {
	const line = JSON.stringify(record);
	evidence.update(`${line}\n`);
	console.log(line);
}

export function git(...argv: string[]): string {
	const operation = argv[0] === 'rev-parse' ? 'head'
		: argv.length > 4 ? 'checks'
		: argv[3] === 'tests/security/*.test.ts' ? 'security'
		: argv[3] === 'tests/smoke/*.test.ts' ? 'smoke' : 'inventory';
	const deadlineMs = 30_000;
	const start = performance.now();
	const timing = () => `elapsedMs=${Math.round(performance.now() - start)} deadlineMs=${deadlineMs}`;
	let result;
	try {
		result = Bun.spawnSync(['git', ...argv], { cwd: root, timeout: deadlineMs });
	} catch {
		throw new Error(`Git inventory failed: operation=${operation} spawn=threw ${timing()}`);
	}
	if (result.exitCode !== 0) {
		const signal = result.signalCode ?? 'none';
		throw new Error(`Git inventory failed: operation=${operation} exit=${result.exitCode} signal=${signal}` +
			` timeout=${result.exitedDueToTimeout ?? 'unknown'} ${timing()}` +
			` stdoutBytes=${result.stdout.byteLength} stderrBytes=${result.stderr.byteLength}`);
	}
	return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(result.stdout);
}

function relative(file: string): string {
	return path.isAbsolute(file) ? path.relative(root, file).replaceAll('\\', '/') : file;
}

function digest(files: readonly string[]): string {
	return createHash('sha256').update(files.join('\n')).digest('hex');
}

function assertSafeNames(names: readonly string[]): void {
	if (names.some(name => name.includes('\uFFFD') || redactSecrets(name) !== name)) {
		throw new Error('Lossy Bun identity');
	}
}

// Freeze the index before any check runs. Never spawn Git while emitting evidence.
export function checkInventory(items: ReturnType<typeof buildSurfaceItems>, readGit = git) {
	const tests = items.filter(item => item.argv[0] === 'bun' && item.argv.includes('test'));
	const targets = tests.map(item => relative(item.argv[item.argv.indexOf('test') + 1]));
	const specs = targets.map(target => target.endsWith('.test.ts') ? target : `${target}/*.test.ts`);
	if (!specs.length) throw new Error('Empty checks inventory');
	const tracked = readGit('ls-files', '-z', '--', ...specs).split('\0');
	if (tracked.pop() !== '' || tracked.includes('') || new Set(tracked).size !== tracked.length) {
		throw new Error('Malformed Git inventory');
	}
	const inventory = new Map<string, { target: string; files: string[] }>();
	for (const [index, item] of tests.entries()) {
		const target = targets[index];
		const files = tracked.filter(file => target.endsWith('.test.ts') ? file === target
			: file.startsWith(`${target}/`) && file.endsWith('.test.ts'));
		if (!files.length || inventory.has(item.file)) {
			throw new Error(`Invalid Git inventory for ${target}`);
		}
		inventory.set(item.file, { target, files });
	}
	return (file: string, argv: string[]) => {
		const entry = inventory.get(file);
		if (!entry || entry.target !== relative(argv[argv.indexOf('test') + 1])) {
			throw new Error(`Unexpected Bun target for ${file}`);
		}
		return entry.files;
	};
}

async function execute(
	surfaces: ValidationSurface[],
	expected: string[],
	filesFor: ReturnType<typeof checkInventory>,
	testFiles?: string[],
): Promise<void> {
	assertSafeNames(expected);
	const dir = await mkdtemp(path.join(tmpdir(), 'swarm-junit-'));
	try {
		await executeBatch(dir, surfaces, expected, filesFor, testFiles);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function executeBatch(
	bunJUnitDir: string,
	surfaces: ValidationSurface[],
	expected: string[],
	filesFor: ReturnType<typeof checkInventory>,
	testFiles?: string[],
): Promise<void> {
	const result = await validateRepository({
		bunJUnitDir,
		root,
		mode: 'full',
		surfaces,
		testFiles,
		testTimeoutMs: 120_000,
		perItemTimeoutMs: 180_000,
		suiteTimeoutMs: 1_500_000,
		maxOutputBytes: WINDOWS_CI_MAX_OUTPUT_BYTES,
	});
	for (const row of result.results) {
		if (row.status === 'passed' && row.exitCode === 0) continue;
		console.error(JSON.stringify({ file: relative(row.file), status: row.status, exitCode: row.exitCode, reason: row.reason }));
		console.error((row.stdout ?? '').slice(-8_192));
		console.error((row.stderr ?? '').slice(-8_192));
	}
	verifyReceipts(expected, result.results.map((row) => ({ ...row, file: relative(row.file) })));
	assertNativeWindowsResult(result.runtime.platform, result.status);
	for (const [index, row] of result.results.entries()) {
		for (const stream of [row.stdout ?? '', row.stderr ?? '']) {
			for (const line of stream.split(/\r?\n/)) {
				if (evidenceLines < 64 && /^\[ISSUE-[^\]]+-EVIDENCE\]/.test(line)) {
					console.log(line.slice(0, 1024));
					evidenceLines++;
				}
			}
		}
		if (row.argv[0] === 'bun' && row.argv.includes('test')) {
			const counts = parseBunRowCounts(row);
			const file = relative(row.file);
			if (row.kind === 'test' && counts.files !== 1) {
				throw new Error(`Expected a single Bun file result: ${file}`);
			}
			if (file === 'tests/unit/tools/test-runner.test.ts' && !/\(pass\)[^\r\n]*accepts direct test files for convention scope without source extensions/.test(`${row.stdout ?? ''}\n${row.stderr ?? ''}`)) {
				throw new Error('Pester-dependent test did not run and pass');
			}
			const files = filesFor(file, row.argv);
			assertSafeNames([file, ...files]);
			const bytes = await readFile(path.join(bunJUnitDir, `${index}.xml`));
			try {
				const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
				// The callback runs on decoded names before any row leaves this process.
				const identities = parseBunIdentities(xml, counts, files, root, () => {
					throw new Error('Lossy Bun identity');
				});
				if (requiredShortNames.some(test => test.file === file)) shortRows.push(...identities);
				for (const identity of identities) {
					emitEvidence({ bunTestIdentity: file, ...identity });
				}
			} catch (cause) {
				throw new Error(`Bun identity receipt failed: ${file}`, { cause });
			}
			emitEvidence({ bunTestReceipt: file, ...counts, lossless: true });
		}
	}
	emitEvidence({ surfaces, ...result.summary, inventorySha256: digest(expected) });
}

async function main(): Promise<void> {
	assertNativeWindowsHost(process.platform, process.arch);
	const [lane, index, ...extras] = process.argv.slice(2);
	if (extras.length || (lane !== 'unit' && index !== undefined)) throw new Error('unexpected lane arguments');
	const expectedSha = process.env.SWARM_CI_SHA;
	const commit = git('rev-parse', 'HEAD').trim();
	if (!expectedSha || !/^[0-9a-f]{40}$/.test(expectedSha) || expectedSha !== commit || process.env.GITHUB_SHA !== commit) throw new Error('Checkout differs from CI SHA');
	if (lane === 'unit' || lane === 'integration') {
		const shard = lane === 'unit' && /^[1-6]$/.test(index ?? '') ? Number(index) : 1;
		if (lane === 'unit' && !/^[1-6]$/.test(index ?? '')) throw new Error('invalid unit shard');
		const tracking = git('ls-files', '-z', '--', '*.test.ts').split('\0').filter(Boolean);
		const inventory = tracking.filter((p) => (lane === 'unit' ? unitFile : integrationFile).test(p)).sort();
		const discovered = buildSurfaceItems({ root, surfaces: [lane] }).map((item) => relative(item.file)).sort();
		if (inventory.length === 0 || JSON.stringify(inventory) !== JSON.stringify(discovered)) {
			throw new Error(`Tracked and discovered ${lane} inventories differ: ${inventory.length} versus ${discovered.length}`);
		}
		const selected = partitionFiles(inventory, shard, lane === 'unit' ? shardCount : 1);
		if (lane === 'unit') await probeShortNames();
		let failed = 0;
		// Batch for bounded reporting, not for discovery or command-line filtering.
		for (let offset = 0; offset < selected.length; offset += 32) {
			const batch = selected.slice(offset, offset + 32);
			try {
				await execute([lane], batch, file => [file], batch);
			} catch (error) {
				console.error(error);
				failed += 1;
			}
		}
		if (failed) throw new Error(`${failed} ${lane} batches did not pass`);
		if (lane === 'unit') assertShortNamePasses(inventory, selected, shortRows);
		console.log(JSON.stringify({ lane, shard, commit, verifiedFiles: selected.length, allFiles: inventory.length, allFilesSha256: digest(inventory), shardSha256: digest(selected), evidenceSha256: evidence.digest('hex') }));
		return;
	}
	const checks: ValidationSurface[] = ['security', 'memory-recall-regression', 'smoke', 'php-validation'];
	if (lane !== 'checks') throw new Error('unknown Windows CI lane');
	const items = buildSurfaceItems({ root, surfaces: checks });
	const expected = items.map((item) => item.file);
	await execute(checks, expected, checkInventory(items));
	console.log(JSON.stringify({ lane, commit, commands: expected.length, commandsSha256: digest(expected), evidenceSha256: evidence.digest('hex') }));
}

if (import.meta.main) await main();
