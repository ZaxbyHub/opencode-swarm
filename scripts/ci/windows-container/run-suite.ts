import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { buildSurfaceItems, type ValidationSurface, validateRepository } from '../repository-validation';
import { parseBunCounts, partitionFiles, verifyReceipts } from './suite-receipts';

const root = process.cwd();
const unitFile = /^(?:src\/|tests\/(?:(?:unit|adversarial|architect|cli|tools|helpers)\/|[^/]+\.test\.ts$))/;
const integrationFile = /^(?:tests\/integration\/|test\/)/;
const shardCount = 6;
// Bun prints the footer after the case log. Some real files emit > 64 KiB;
// keep the larger buffer local to this bounded, 32-file CI batch.
export const WINDOWS_CI_MAX_OUTPUT_BYTES = 1024 * 1024;
let evidenceLines = 0;

function git(...argv: string[]): string {
	const result = Bun.spawnSync(['git', ...argv], { cwd: root, timeout: 30_000 });
	if (result.exitCode !== 0) throw new Error(`Git inventory failed: ${result.stderr.toString().slice(0, 500)}`);
	return result.stdout.toString();
}

function relative(file: string): string {
	return path.isAbsolute(file) ? path.relative(root, file).replaceAll('\\', '/') : file;
}

function digest(files: readonly string[]): string {
	return createHash('sha256').update(files.join('\n')).digest('hex');
}

export async function execute(
	surfaces: ValidationSurface[],
	expected: string[],
	testFiles?: string[],
): Promise<void> {
	const result = await validateRepository({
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
	if (result.runtime.platform !== 'win32' || result.status !== 'passed') {
		throw new Error(`Native Windows validation not green: ${result.runtime.platform} ${result.status}`);
	}
	for (const row of result.results) {
		for (const stream of [row.stdout ?? '', row.stderr ?? '']) {
			for (const line of stream.split(/\r?\n/)) {
				if (evidenceLines < 64 && /^\[ISSUE-[^\]]+-EVIDENCE\]/.test(line)) {
					console.log(line.slice(0, 1024));
					evidenceLines++;
				}
			}
		}
		if (row.argv[0] === 'bun' && row.argv.includes('test')) {
			const stream = /Ran \d+ tests? across /.test(row.stderr ?? '') ? row.stderr : row.stdout;
			const file = relative(row.file);
			let counts: ReturnType<typeof parseBunCounts>;
			try {
				counts = parseBunCounts(stream ?? '');
			} catch (error) {
				throw new Error(`Missing or invalid Bun counts for ${file}; captured stdout=${Buffer.byteLength(row.stdout ?? '')}, stderr=${Buffer.byteLength(row.stderr ?? '')}`, { cause: error });
			}
			if (row.kind === 'test' && counts.files !== 1) {
				throw new Error(`Expected a single Bun file result: ${file}`);
			}
			if (file === 'tests/unit/tools/test-runner.test.ts' && !/\(pass\)[^\r\n]*accepts direct test files for convention scope without source extensions/.test(stream ?? '')) {
				throw new Error('Pester-dependent test did not run and pass');
			}
			console.log(JSON.stringify({ bunTestReceipt: file, ...counts }));
		}
	}
	console.log(JSON.stringify({ surfaces, ...result.summary, inventorySha256: digest(expected) }));
}

async function main(): Promise<void> {
	if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Expected native Windows x64');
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
		console.log(JSON.stringify({ lane, shard, commit, verifiedFiles: selected.length, allFiles: inventory.length, allFilesSha256: digest(inventory), shardSha256: digest(selected) }));
		return;
	}
	const checks: ValidationSurface[] = ['security', 'memory-recall-regression', 'smoke', 'php-validation'];
	if (lane !== 'checks') throw new Error('unknown Windows CI lane');
	const expected = buildSurfaceItems({ root, surfaces: checks }).map((item) => item.file);
	await execute(checks, expected);
	console.log(JSON.stringify({ lane, commit, commands: expected.length, commandsSha256: digest(expected) }));
}

if (import.meta.main) await main();
