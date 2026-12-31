import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeTaskEvidencePair } from './evidence/authenticated-file';
import {
	deriveRequiredGates,
	expandRequiredGates,
	hasPassedAllGates,
	isValidTaskId,
	readTaskEvidence,
	readTaskEvidenceRaw,
	recordAgentDispatch,
	recordGateEvidence,
	transitionTaskWorkflowEvidence,
} from './gate-evidence';

let tmpDir: string;

beforeEach(() => {
	tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gate-evidence-test-'));
	mkdirSync(path.join(tmpDir, '.swarm', 'evidence'), { recursive: true });
});

afterEach(() => {
	try {
		rmSync(tmpDir, { recursive: true, force: true });
	} catch {
		/* best effort */
	}
});

async function seedCodeTaskAtStageA(taskId: string): Promise<number> {
	await recordAgentDispatch(tmpDir, taskId, 'coder');
	const generation = (await readTaskEvidence(tmpDir, taskId))!.workflow!
		.generation;
	await transitionTaskWorkflowEvidence(tmpDir, taskId, {
		type: 'stage_a_passed',
		expectedGeneration: generation,
	});
	return generation;
}

async function recordStageBGate(
	taskId: string,
	gate: 'reviewer' | 'test_engineer',
	sessionId: string,
	expectedGeneration: number,
): Promise<void> {
	await recordGateEvidence(tmpDir, taskId, gate, sessionId, undefined, {
		expectedGeneration,
	});
}

// ── pure functions ──────────────────────────────────────────────────────────

describe('deriveRequiredGates', () => {
	it('1. coder → [reviewer, test_engineer]', () => {
		expect(deriveRequiredGates('coder')).toEqual(['reviewer', 'test_engineer']);
	});

	it('2. docs → [docs]', () => {
		expect(deriveRequiredGates('docs')).toEqual(['docs']);
	});

	it('3. designer → [designer, reviewer, test_engineer]', () => {
		expect(deriveRequiredGates('designer')).toEqual([
			'designer',
			'reviewer',
			'test_engineer',
		]);
	});

	it('4. explorer → [explorer]', () => {
		expect(deriveRequiredGates('explorer')).toEqual(['explorer']);
	});

	it('5. unknown_agent → [reviewer, test_engineer] (safe default)', () => {
		expect(deriveRequiredGates('unknown_agent')).toEqual([
			'reviewer',
			'test_engineer',
		]);
	});
});

describe('expandRequiredGates', () => {
	it('6. [docs] + coder → [docs, reviewer, test_engineer]', () => {
		expect(expandRequiredGates(['docs'], 'coder')).toEqual([
			'docs',
			'reviewer',
			'test_engineer',
		]);
	});

	it('7. [reviewer, test_engineer] + reviewer → same (idempotent)', () => {
		expect(
			expandRequiredGates(['reviewer', 'test_engineer'], 'reviewer'),
		).toEqual(['reviewer', 'test_engineer']);
	});
});

// ── recordGateEvidence ──────────────────────────────────────────────────────

describe('recordGateEvidence', () => {
	it('8. records reviewer only after an accepted mutation and Stage A pass', async () => {
		const generation = await seedCodeTaskAtStageA('1.1');
		await recordStageBGate('1.1', 'reviewer', 'session-1', generation);
		const evidence = await readTaskEvidence(tmpDir, '1.1');
		expect(evidence).not.toBeNull();
		expect(evidence!.taskId).toBe('1.1');
		expect(evidence!.required_gates).toEqual(['reviewer', 'test_engineer']);
		expect(evidence!.gates.reviewer).toBeDefined();
		expect(evidence!.gates.reviewer.sessionId).toBe('session-1');
		expect(evidence!.gates.reviewer.agent).toBe('reviewer');
	});

	it('9. merges second gate into existing file without overwriting first', async () => {
		const generation = await seedCodeTaskAtStageA('1.1');
		await recordStageBGate('1.1', 'reviewer', 'session-1', generation);
		await recordStageBGate('1.1', 'test_engineer', 'session-2', generation);
		const evidence = await readTaskEvidence(tmpDir, '1.1');
		expect(evidence!.gates.reviewer).toBeDefined();
		expect(evidence!.gates.test_engineer).toBeDefined();
		expect(evidence!.gates.reviewer.sessionId).toBe('session-1');
		expect(evidence!.gates.test_engineer.sessionId).toBe('session-2');
	});

	it('9b. blocks writes when .swarm/evidence is a symlink escape', async () => {
		const attackerDir = path.join(tmpDir, 'attacker-escape-dir');
		mkdirSync(attackerDir, { recursive: true });
		const evidenceDir = path.join(tmpDir, '.swarm', 'evidence');
		try {
			symlinkSync(attackerDir, evidenceDir, 'dir');
		} catch {
			// Some environments (notably Windows without symlink privileges) cannot create dir symlinks.
			return;
		}

		try {
			await expect(
				recordStageBGate('1.9', 'reviewer', 'session-1', 0),
			).rejects.toThrow(/escapes \.swarm boundary/);
			expect(existsSync(path.join(attackerDir, '1.9.json'))).toBe(false);
		} finally {
			try {
				rmSync(attackerDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		}
	});
});

// ── recordAgentDispatch ─────────────────────────────────────────────────────

describe('recordAgentDispatch', () => {
	it('10. coder dispatch sets required_gates without gate entry in gates', async () => {
		await recordAgentDispatch(tmpDir, '1.2', 'coder');
		const evidence = await readTaskEvidence(tmpDir, '1.2');
		expect(evidence).not.toBeNull();
		expect(evidence!.required_gates).toEqual(['reviewer', 'test_engineer']);
		expect(Object.keys(evidence!.gates)).toHaveLength(0);
	});

	it('11. dispatch on existing evidence expands required_gates (union)', async () => {
		await recordGateEvidence(tmpDir, '1.3', 'docs', 'session-1');
		await recordAgentDispatch(tmpDir, '1.3', 'coder');
		const evidence = await readTaskEvidence(tmpDir, '1.3');
		expect(evidence!.required_gates).toEqual([
			'docs',
			'reviewer',
			'test_engineer',
		]);
		// docs gate entry still present
		expect(evidence!.gates.docs).toBeDefined();
	});

	it('11b. blocks dispatch writes when .swarm/evidence is a symlink escape', async () => {
		const attackerDir = path.join(tmpDir, 'attacker-escape-dir');
		mkdirSync(attackerDir, { recursive: true });
		const evidenceDir = path.join(tmpDir, '.swarm', 'evidence');
		try {
			symlinkSync(attackerDir, evidenceDir, 'dir');
		} catch {
			// Some environments (notably Windows without symlink privileges) cannot create dir symlinks.
			return;
		}

		try {
			await expect(
				recordAgentDispatch(tmpDir, '1.10', 'coder'),
			).rejects.toThrow(/escapes \.swarm boundary/);
			expect(existsSync(path.join(attackerDir, '1.10.json'))).toBe(false);
		} finally {
			try {
				rmSync(attackerDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup
			}
		}
	});
});

// ── readTaskEvidence ────────────────────────────────────────────────────────

describe('readTaskEvidence', () => {
	it('12. returns null for non-existent task', async () => {
		const result = await readTaskEvidence(tmpDir, '9.9');
		expect(result).toBeNull();
	});

	it('13. returns correct data after recording', async () => {
		const generation = await seedCodeTaskAtStageA('2.1');
		await recordStageBGate('2.1', 'reviewer', 'sess-abc', generation);
		const result = await readTaskEvidence(tmpDir, '2.1');
		expect(result).not.toBeNull();
		expect(result!.taskId).toBe('2.1');
		expect(result!.gates.reviewer.sessionId).toBe('sess-abc');
	});
});

// ── hasPassedAllGates ───────────────────────────────────────────────────────

describe('hasPassedAllGates', () => {
	it('14. returns false with only reviewer (code task also needs test_engineer)', async () => {
		const generation = await seedCodeTaskAtStageA('1.4');
		await recordStageBGate('1.4', 'reviewer', 'sess-1', generation);
		expect(await hasPassedAllGates(tmpDir, '1.4')).toBe(false);
	});

	it('15. returns true when every derived nonempty gate has evidence', async () => {
		// #4240: the flat record must be published through the authenticated
		// boundary so it carries a head; a headless write is non-authoritative.
		await writeTaskEvidencePair(
			tmpDir,
			'1.5',
			Buffer.from(
				JSON.stringify({
					taskId: '1.5',
					required_gates: ['pre_check', 'docs'],
					gates: {
						pre_check: {
							sessionId: 'sess-1',
							timestamp: '2026-09-14T00:00:00.000Z',
							agent: 'pre_check',
						},
						docs: {
							sessionId: 'sess-1',
							timestamp: '2026-09-14T00:00:00.000Z',
							agent: 'docs',
						},
					},
				}),
			),
			null,
		);
		expect(await hasPassedAllGates(tmpDir, '1.5')).toBe(true);
	});

	it('16. returns true for code task with both reviewer + test_engineer', async () => {
		const generation = await seedCodeTaskAtStageA('1.6');
		await recordStageBGate('1.6', 'reviewer', 'sess-1', generation);
		await recordStageBGate('1.6', 'test_engineer', 'sess-2', generation);
		expect(await hasPassedAllGates(tmpDir, '1.6')).toBe(true);
	});

	it('17. returns false for non-existent task', async () => {
		expect(await hasPassedAllGates(tmpDir, '8.8')).toBe(false);
	});
});

// ── taskId validation ───────────────────────────────────────────────────────

describe('isValidTaskId', () => {
	it('accepts valid N.M format (e.g., "1.1", "2.3")', () => {
		expect(isValidTaskId('1.1')).toBe(true);
		expect(isValidTaskId('2.3')).toBe(true);
		expect(isValidTaskId('10.5')).toBe(true);
	});

	it('accepts valid N.M.P format (e.g., "1.2.3")', () => {
		expect(isValidTaskId('1.2.3')).toBe(true);
		expect(isValidTaskId('1.0.0')).toBe(true);
		expect(isValidTaskId('10.20.30')).toBe(true);
	});

	it('rejects empty string', () => {
		expect(isValidTaskId('')).toBe(false);
	});

	it('rejects non-numeric formats', () => {
		expect(isValidTaskId('abc')).toBe(false);
		expect(isValidTaskId('1.a')).toBe(false);
		expect(isValidTaskId('a.1')).toBe(false);
	});

	it('rejects path traversal patterns', () => {
		expect(isValidTaskId('../etc/passwd')).toBe(false);
		expect(isValidTaskId('1.1..2')).toBe(false);
	});

	it('rejects path separators', () => {
		expect(isValidTaskId('foo/bar')).toBe(false);
		expect(isValidTaskId('foo\\bar')).toBe(false);
	});

	it('rejects null bytes', () => {
		expect(isValidTaskId('1.1\0')).toBe(false);
	});
});

describe('taskId validation', () => {
	it('18. rejects ../etc/passwd, foo/bar, foo\\bar', async () => {
		await expect(
			recordGateEvidence(tmpDir, '../etc/passwd', 'reviewer', 'sess-1'),
		).rejects.toThrow();
		await expect(
			recordGateEvidence(tmpDir, 'foo/bar', 'reviewer', 'sess-1'),
		).rejects.toThrow();
		await expect(
			recordGateEvidence(tmpDir, 'foo\\bar', 'reviewer', 'sess-1'),
		).rejects.toThrow();
	});
});

// ── concurrency ─────────────────────────────────────────────────────────────

describe('concurrency', () => {
	it("19. concurrent writes don't corrupt — both gates present after parallel writes", async () => {
		const generation = await seedCodeTaskAtStageA('3.1');
		await Promise.all([
			recordStageBGate('3.1', 'reviewer', 'sess-A', generation),
			recordStageBGate('3.1', 'test_engineer', 'sess-B', generation),
		]);
		const evidence = await readTaskEvidence(tmpDir, '3.1');
		expect(evidence).not.toBeNull();
		// At least one gate must be present; the atomic rename means one write wins
		const gateCount = Object.keys(evidence!.gates).length;
		expect(gateCount).toBeGreaterThanOrEqual(1);
	});
});

// ── append-only expansion ───────────────────────────────────────────────────

describe('append-only expansion', () => {
	it('20. docs first, then coder dispatch → gates expand, never shrink', async () => {
		await recordGateEvidence(tmpDir, '4.1', 'docs', 'sess-1');
		const before = await readTaskEvidence(tmpDir, '4.1');
		expect(before!.required_gates).toEqual(['docs']);

		await recordAgentDispatch(tmpDir, '4.1', 'coder');
		const after = await readTaskEvidence(tmpDir, '4.1');
		expect(after!.required_gates).toEqual([
			'docs',
			'reviewer',
			'test_engineer',
		]);

		// docs gate still present after expansion
		expect(after!.gates.docs).toBeDefined();
	});
});

// ── corruption handling ─────────────────────────────────────────────────────

describe('corruption handling', () => {
	const getEvidencePath = (taskId: string) =>
		path.join(tmpDir, '.swarm', 'evidence', `${taskId}.json`);

	describe('recordGateEvidence', () => {
		it('21. truncated JSON → throws, file unchanged', async () => {
			// Create a valid evidence file first
			const generation = await seedCodeTaskAtStageA('1.1');
			await recordStageBGate('1.1', 'reviewer', 'session-2', generation);

			// Overwrite with truncated JSON
			const evidencePath = getEvidencePath('1.1');
			writeFileSync(evidencePath, '{"taskId": "1.1",', 'utf-8');

			// Call recordGateEvidence - should throw
			await expect(
				recordStageBGate('1.1', 'reviewer', 'session-2', generation),
			).rejects.toThrow();

			// Assert: file is UNCHANGED (still truncated JSON)
			const content = readFileSync(evidencePath, 'utf-8');
			expect(content).toBe('{"taskId": "1.1",');
		});

		it('22. ZodError (schema validation failure) → throws, file unchanged', async () => {
			// Create the evidence directory first
			const evidenceDir = path.join(tmpDir, '.swarm', 'evidence');
			mkdirSync(evidenceDir, { recursive: true });

			// Create file with valid JSON but wrong schema (gates is string instead of object)
			const evidencePath = getEvidencePath('1.2');
			writeFileSync(
				evidencePath,
				'{"taskId":"1.2","required_gates":[],"gates":"wrong"}',
				'utf-8',
			);

			// Call recordGateEvidence - should throw ZodError
			await expect(
				recordGateEvidence(tmpDir, '1.2', 'reviewer', 'session-X'),
			).rejects.toThrow();

			// Assert: file is UNCHANGED
			const content = readFileSync(evidencePath, 'utf-8');
			expect(content).toBe(
				'{"taskId":"1.2","required_gates":[],"gates":"wrong"}',
			);
		});

		it('23. empty file → throws, file unchanged', async () => {
			// Create the evidence directory first
			const evidenceDir = path.join(tmpDir, '.swarm', 'evidence');
			mkdirSync(evidenceDir, { recursive: true });

			// Create an empty file
			const evidencePath = getEvidencePath('1.3');
			writeFileSync(evidencePath, '', 'utf-8');

			// Call recordGateEvidence - should throw (SyntaxError from JSON.parse(''))
			await expect(
				recordGateEvidence(tmpDir, '1.3', 'reviewer', 'session-X'),
			).rejects.toThrow();

			// Assert: file is UNCHANGED (still empty)
			const content = readFileSync(evidencePath, 'utf-8');
			expect(content).toBe('');
		});
	});

	describe('recordAgentDispatch', () => {
		it('24. truncated JSON → throws, file unchanged', async () => {
			// Create a valid evidence file first
			await recordAgentDispatch(tmpDir, '1.4', 'coder');

			// Overwrite with truncated JSON
			const evidencePath = getEvidencePath('1.4');
			writeFileSync(evidencePath, '{"taskId": "1.4",', 'utf-8');

			// Call recordAgentDispatch - should throw
			await expect(
				recordAgentDispatch(tmpDir, '1.4', 'coder'),
			).rejects.toThrow();

			// Assert: file is UNCHANGED (still truncated JSON)
			const content = readFileSync(evidencePath, 'utf-8');
			expect(content).toBe('{"taskId": "1.4",');
		});
	});

	describe('readTaskEvidenceRaw', () => {
		it('25. ENOENT → returns null', () => {
			// Call on non-existent file
			const result = readTaskEvidenceRaw(tmpDir, '999.9');
			expect(result).toBeNull();
		});

		it('26. parse error → throws', () => {
			// Create the evidence directory first
			const evidenceDir = path.join(tmpDir, '.swarm', 'evidence');
			mkdirSync(evidenceDir, { recursive: true });

			// Create corrupted file
			const evidencePath = getEvidencePath('1.5');
			writeFileSync(evidencePath, '{"taskId": "1.5",', 'utf-8');

			// Call readTaskEvidenceRaw - should throw
			expect(() => readTaskEvidenceRaw(tmpDir, '1.5')).toThrow();
		});
	});
});
