type Receipt = { file: string; status: string; exitCode: number | null; startedAt: string | null };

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
