import { stripVTControlCharacters } from 'node:util';

type Receipt = { file: string; status: string; exitCode: number | null; startedAt: string | null };

export const WINDOWS_CI_MAX_OUTPUT_BYTES = 1_048_576;

type BunRow = {
	file: string;
	argv: readonly string[];
	stdout?: string;
	stderr?: string;
};

/** Parse one fully drained row and name the evidence boundary on failure. */
export function parseBunRowCounts(row: BunRow) {
	const stdout = row.stdout ?? '';
	const stderr = row.stderr ?? '';
	const stream = /Ran \d+ tests? across /.test(stderr) ? stderr : stdout;
	try {
		return parseBunCounts(stream);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(
			`${row.file}: ${detail}; stdout=${stdout.length} stderr=${stderr.length}`,
			{ cause: error },
		);
	}
}

export function partitionFiles(files: readonly string[], shard: number, count: number): string[] {
	if (!Number.isSafeInteger(count) || !Number.isSafeInteger(shard) || shard < 1 || shard > count) {
		throw new Error('invalid shard geometry');
	}
	if (new Set(files).size !== files.length) throw new Error('duplicate file in test inventory');
	const selected = [...files].sort().filter((_, index) => index % count === shard - 1);
	if (selected.length === 0) throw new Error('empty test shard');
	return selected;
}

export function verifyReceipts(expected: readonly string[], receipts: readonly Receipt[]): void {
	const pending = new Set(expected);
	if (pending.size === 0 || pending.size !== expected.length) throw new Error('empty or duplicate expected inventory');
	const seen = new Set<string>();
	for (const receipt of receipts) {
		if (seen.has(receipt.file)) throw new Error(`duplicate receipt: ${receipt.file}`);
		if (!pending.delete(receipt.file)) throw new Error(`unexpected receipt: ${receipt.file}`);
		seen.add(receipt.file);
		if (receipt.status !== 'passed' || receipt.exitCode !== 0 || !receipt.startedAt) {
			throw new Error(`no successful native result: ${receipt.file}`);
		}
	}
	if (pending.size > 0) throw new Error(`missing ${pending.size} test receipts: ${[...pending].slice(0, 5).join(', ')}`);
}

/** The suite runner must itself execute on native Windows x64. */
export function assertNativeWindowsHost(platform: string, arch: string): void {
	if (platform !== 'win32' || arch !== 'x64') throw new Error('Expected native Windows x64');
}

/** A batch is green only when the validator ran on a win32 runtime AND passed. */
export function assertNativeWindowsResult(runtimePlatform: string, status: string): void {
	if (runtimePlatform !== 'win32' || status !== 'passed') {
		throw new Error(`Native Windows validation not green: ${runtimePlatform} ${status}`);
	}
}

/** Parse the terminal summary of the pinned Bun test CLI, not its status code alone. */
export function parseBunCounts(output: string) {
	const text = stripVTControlCharacters(output).replaceAll('\r\n', '\n').trimEnd();
	const summary = /^\s*(\d+) pass\n(?:\s*(\d+) skip\n)?(?:\s*(\d+) todo\n)?\s*(\d+) fail\n(?:\s*\d+ expect\(\) calls?\n)?\s*Ran (\d+) tests? across (\d+) files?\. \[[^\n]+\]$/m.exec(text);
	if (!summary || summary.index + summary[0].length !== text.length) {
		throw new Error('missing terminal Bun test counts');
	}
	const [passed, skipped, todo, failed, total, files] = summary.slice(1).map((n) => Number(n ?? 0));
	if (failed !== 0 || total < 1 || files < 1 || passed + skipped + todo + failed !== total) {
		throw new Error('inconsistent or non-green Bun test counts');
	}
	return { passed, skipped, todo, total, files };
}
