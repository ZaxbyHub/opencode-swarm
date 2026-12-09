import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

test('AC12 publishes the smoke-verified artifact from the same trusted release job', () => {
	const yaml = readFileSync(
		new URL(
			'../../../.github/workflows/release-and-publish.yml',
			import.meta.url,
		),
		'utf8',
	);
	const job = yaml
		.split('\n  publish-npm:\n')[1]
		?.split('\n  update-release-notes:\n')[0];
	expect(job).toBeDefined();
	const publish = job ?? '';
	expect(publish).toContain('environment: npm');
	expect(publish).toContain('id-token: write');
	expect(publish).toContain(
		'ref: $' + '{{ needs.release-please.outputs.tag_name }}',
	);
	expect(publish).toContain('SWARM_PACKAGE_SMOKE_REQUIRE_BINARIES');
	expect(publish).toContain('bun run package:smoke');
	expect(publish).toContain(
		'VERIFIED_PACKAGE_DIR: $' +
			'{{ steps.verified-package.outputs.artifact-dir }}',
	);
	expect(publish).toContain(
		'node scripts/publish-verified-package.mjs "$VERIFIED_PACKAGE_DIR"',
	);
	expect(publish).not.toMatch(
		/^\s*(?:NODE_AUTH_TOKEN=\S+\s+)?npm publish(?:\s|$)/m,
	);
});
