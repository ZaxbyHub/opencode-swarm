import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const REF_PATH =
	'.opencode/skills/swarm-pr-review/references/probe-provenance.md';

function section(text: string, heading: string): string {
	const lines = text.split(/\r?\n/);
	const start = lines.indexOf(heading);
	if (start === -1) throw new Error(`heading not found: ${heading}`);
	const level = heading.match(/^#+/)?.[0].length ?? 0;
	let end = lines.length;
	for (let i = start + 1; i < lines.length; i++) {
		const match = lines[i].match(/^(#+) /);
		if (match && match[1].length <= level) {
			end = i;
			break;
		}
	}
	return lines.slice(start, end).join('\n').replace(/\s+/g, ' ');
}

describe('issue #3960 AC5 — runner-originated probe receipt contract', () => {
	const receiptSection = section(
		readFileSync(join(ROOT, REF_PATH), 'utf8'),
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
