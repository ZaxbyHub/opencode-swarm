import { describe, expect, test } from 'bun:test';
import { readRepoFile as read, sectionFlat as section } from './skill-text';

const REF_PATH =
	'.opencode/skills/swarm-pr-review/references/probe-provenance.md';

describe('issue #3960 AC5 — runner-originated probe receipt contract', () => {
	const receiptSection = section(
		read(REF_PATH),
		'## Runner-mediated probe receipt (pinned read-only lanes)',
	);

	test('defines a Probe request adjudicated via a runner-originated receipt outside the reviewed tree', () => {
		expect(receiptSection).toContain('**Probe request**');
		expect(receiptSection).toContain('**runner-originated receipt**');
		expect(receiptSection).toContain(
			'Every runner-originated receipt MUST be written by the runner or authorized isolated executor outside the reviewed tree and MUST carry all of the following fields',
		);
	});

	test('pins the numeric exit status and separate-stream wording', () => {
		expect(receiptSection).toContain(
			'**exit status** — numeric exit code (or terminating signal)',
		);
		expect(receiptSection).toContain(
			'**separate stdout and stderr** — distinct captured streams carrying the decisive output',
		);
	});

	test('requires every mandatory receipt field', () => {
		for (const field of [
			'**revision**',
			'**command**',
			'**cwd**',
			'**inputs**',
			'**interpreter and environment identity**',
			'**exit status**',
			'**separate stdout and stderr**',
			'decisive output',
			'**timeout/truncation state**',
			'**redaction status**',
			'**complete attempt inventory**',
		]) {
			expect(receiptSection).toContain(field);
		}
	});

	test('refuses incomplete receipts and producer-controlled captures in answer to a Probe request without altering class (b)', () => {
		expect(receiptSection).toContain(
			'In answer to a Probe request, refuse to certify any incomplete receipt (missing any required field above) or any producer-controlled capture',
		);
		expect(receiptSection).toContain(
			'treat an incomplete or producer-controlled capture supplied for a Probe request as uncertified (`BLOCKED` / `UNVERIFIED`, never `EXECUTION_PROVEN`)',
		);
		expect(receiptSection).toContain(
			'does not alter class `(b) packet-supplied` default producer transcripts',
		);
	});
});
