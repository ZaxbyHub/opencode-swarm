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

function git(...argv: string[]): string {
	const result = Bun.spawnSync(['git', ...argv], { cwd: root, timeout: 30_000 });
	if (result.exitCode !== 0) throw new Error(`Git inventory failed: ${result.stderr.toString().slice(0, 500)}`);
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

async function execute(
	surfaces: ValidationSurface[],
	expected: string[],
	testFiles?: string[],
): Promise<void> {
	assertSafeNames(expected);
	const dir = await mkdtemp(path.join(tmpdir(), 'swarm-junit-'));
	try {
		await executeBatch(dir, surfaces, expected, testFiles);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function executeBatch(
	bunJUnitDir: string,
	surfaces: ValidationSurface[],
	expected: string[],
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
			const target = relative(row.argv[row.argv.indexOf('test') + 1]);
			const files = row.kind === 'test' ? [file] : target.endsWith('.test.ts') ? [target]
				: git('ls-files', '-z', '--', `${target}/*.test.ts`).split('\0').filter(Boolean);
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
				await execute([lane], batch, batch);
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
	const expected = buildSurfaceItems({ root, surfaces: checks }).map((item) => item.file);
	await execute(checks, expected);
	console.log(JSON.stringify({ lane, commit, commands: expected.length, commandsSha256: digest(expected), evidenceSha256: evidence.digest('hex') }));
}

if (import.meta.main) await main();
