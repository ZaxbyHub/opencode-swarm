import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('publishes one release at a time and retains failure evidence per attempt', () => {
	const workflow = readFileSync(
		new URL(
			'../../../.github/workflows/release-and-publish.yml',
			import.meta.url,
		),
		'utf8',
	);
	const job =
		workflow
			.split('\n  publish-npm:\n')[1]
			?.split('\n  update-release-notes:\n')[0] ?? '';
	expect(job).toContain(
		'concurrency:\n      group: npm-release-publication\n      queue: max\n      cancel-in-progress: false',
	);
	const upload = job.split('name: Retain publication receipt')[1] ?? '';
	expect(upload).toContain(
		"always() && steps.verified-package.outcome == 'success'",
	);
	expect(upload).toContain(
		'npm-publication-receipt-$' + '{{ github.run_attempt }}',
	);
	expect(upload).toContain('/publication-intent.json');
	expect(upload).toContain('/publication.json');
});
