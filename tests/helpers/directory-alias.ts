import { expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';

/** For directory identity and containment, not symlink-specific behavior. */
export async function withDirectoryAlias(
	target: string,
	link: string,
	check: () => void | Promise<void>,
): Promise<void> {
	const windows = process.platform === 'win32';
	const real = fs.realpathSync(target);
	expect(path.resolve(link)).not.toBe(real);
	fs.symlinkSync(real, link, windows ? 'junction' : 'dir');
	try {
		expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
		expect(fs.statSync(link).isDirectory()).toBe(true);
		expect(fs.realpathSync(link)).toBe(real);
		await check();
	} finally {
		// Never recursively remove a junction or its containing directory.
		if (windows) fs.rmdirSync(link);
		else fs.unlinkSync(link);
	}
}
