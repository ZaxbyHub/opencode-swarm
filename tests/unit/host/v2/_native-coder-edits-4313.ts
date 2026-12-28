import { expect } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	captureReviewerScopeFileFingerprint,
	reviewerScopeCaptureToFingerprint,
} from '../../../../src/hooks/reviewer-scope-file-fingerprint';
import type { getReviewerScopeGenerationForCoderCall } from '../../../../src/state';

// Check both writes before completion so reconciliation cannot mask lost callbacks.
export async function repeatNativeEdits(
	h: {
		before: (event: unknown) => unknown;
		after: (event: unknown) => unknown;
	},
	directory: string,
	file: string,
	child: string,
	generation: () => ReturnType<typeof getReviewerScopeGenerationForCoderCall>,
) {
	for (const [id, oldString, newString] of [
		['edit-1', 'initial\n', 'first\n'],
		['edit-2', 'first\n', 'second\n'],
	] as const) {
		const event = {
			tool: 'edit',
			sessionID: child,
			id,
			agent: 'coder',
			messageID: id,
			input: { filePath: file, oldString, newString },
		};
		await h.before(event);
		writeFileSync(join(directory, file), newString);
		await h.after({
			...event,
			status: 'completed',
			result: {
				content: 'Edited',
				metadata: {
					files: [{ status: 'modified', additions: 1, deletions: 1 }],
				},
			},
		});
		const expected = reviewerScopeCaptureToFingerprint(
			captureReviewerScopeFileFingerprint(directory, file),
		);
		expect(expected?.kind).toBe('file');
		expect(generation()?.modifiedFiles).toEqual([file]);
		expect(generation()?.modifiedFileFingerprints).toEqual([expected]);
	}
}
