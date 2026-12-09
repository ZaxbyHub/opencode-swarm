/**
 * Issue #1151 PR 2 (Stage A) — task envelope parser tests.
 */
import { describe, expect, it } from 'bun:test';
import {
	extractDispatchIds,
	parseTaskEnvelope,
} from '../../../src/background/task-envelope';

const runningEnvelope =
	'<task id="ses_abc123" state="running">\n<summary>Background task started</summary>\n<task_result>...</task_result>\n</task>';
const completedEnvelope =
	'<task id="ses_abc123" state="completed">\n<summary>Background task completed: review</summary>\n<task_result>looks good</task_result>\n</task>';
const errorEnvelope =
	'<task id="ses_xyz" state="error">\n<task_error>boom</task_error>\n</task>';
const cancelledEnvelope =
	'<task id="ses_cancelled" state="cancelled">\n<task_result>cancelled by parent</task_result>\n</task>';

describe('parseTaskEnvelope', () => {
	it('parses a running envelope', () => {
		expect(parseTaskEnvelope(runningEnvelope)).toEqual({
			sessionId: 'ses_abc123',
			state: 'running',
			summary: 'Background task started',
			resultText: '...',
			resultChars: 3,
			resultTruncated: false,
		});
	});

	it('parses completed, error, and cancelled envelopes', () => {
		expect(parseTaskEnvelope(completedEnvelope)).toMatchObject({
			sessionId: 'ses_abc123',
			state: 'completed',
			summary: 'Background task completed: review',
			resultText: 'looks good',
			resultChars: 10,
			resultTruncated: false,
		});
		expect(parseTaskEnvelope(errorEnvelope)).toEqual({
			sessionId: 'ses_xyz',
			state: 'error',
			errorText: 'boom',
			errorTextHostAuthored: true,
			resultChars: 4,
			resultTruncated: false,
		});
		expect(parseTaskEnvelope(cancelledEnvelope)).toEqual({
			sessionId: 'ses_cancelled',
			state: 'cancelled',
			errorText: 'cancelled by parent',
			resultChars: 19,
			resultTruncated: false,
		});
	});

	it('bounds oversized result text', () => {
		const long = 'x'.repeat(25_000);
		const parsed = parseTaskEnvelope(
			`<task id="ses_long" state="completed"><task_result>${long}</task_result></task>`,
		);
		expect(parsed?.resultChars).toBe(25_000);
		expect(parsed?.resultTruncated).toBe(true);
		expect(parsed?.resultText).toContain('truncated by task-envelope');
	});

	it('returns null for non-envelope text', () => {
		expect(parseTaskEnvelope('just some text')).toBeNull();
		expect(parseTaskEnvelope('')).toBeNull();
		expect(parseTaskEnvelope(undefined)).toBeNull();
		expect(parseTaskEnvelope(null)).toBeNull();
		expect(parseTaskEnvelope(42)).toBeNull();
	});

	it('rejects unknown state values (cannot masquerade as envelope)', () => {
		expect(parseTaskEnvelope('<task id="x" state="bogus">')).toBeNull();
	});

	it('normalizes the upstream canceled spelling to cancelled', () => {
		expect(
			parseTaskEnvelope(
				'<task id="x" state="canceled"><task_error>bye</task_error></task>',
			),
		).toMatchObject({
			sessionId: 'x',
			state: 'cancelled',
			errorText: 'bye',
		});
	});

	it('rejects empty id', () => {
		expect(parseTaskEnvelope('<task id="" state="completed">')).toBeNull();
	});

	it('documents embedded envelope parsing as trust-gated by the observer', () => {
		const parsed = parseTaskEnvelope(
			`untrusted prefix ${completedEnvelope} untrusted suffix`,
		);
		expect(parsed).toMatchObject({
			sessionId: 'ses_abc123',
			state: 'completed',
			resultText: 'looks good',
		});
	});
});

describe('extractDispatchIds', () => {
	it('extracts jobId from metadata and sessionId from the dispatch envelope', () => {
		const output = {
			title: 'review',
			output: runningEnvelope,
			metadata: { background: true, jobId: 'job_999' },
		};
		expect(extractDispatchIds(output)).toEqual({
			subagentSessionId: 'ses_abc123',
			jobId: 'job_999',
		});
	});

	it('falls back to jobId as correlation id when envelope is absent', () => {
		const output = {
			title: 'review',
			output: 'no envelope here',
			metadata: { background: true, jobId: 'job_only' },
		};
		expect(extractDispatchIds(output)).toEqual({
			subagentSessionId: 'job_only',
			jobId: 'job_only',
		});
	});

	it('returns nulls when neither metadata.jobId nor envelope is present', () => {
		expect(
			extractDispatchIds({ title: 't', output: 'nothing', metadata: {} }),
		).toEqual({ subagentSessionId: null, jobId: null });
	});

	it('parses a raw rendered string output', () => {
		expect(extractDispatchIds(runningEnvelope)).toEqual({
			subagentSessionId: 'ses_abc123',
			jobId: null,
		});
	});

	it('ignores a completed envelope at dispatch (only running is a dispatch)', () => {
		const out = { output: completedEnvelope, metadata: {} };
		expect(extractDispatchIds(out)).toEqual({
			subagentSessionId: null,
			jobId: null,
		});
	});

	it('is defensive against non-object / null output', () => {
		expect(extractDispatchIds(null)).toEqual({
			subagentSessionId: null,
			jobId: null,
		});
		expect(extractDispatchIds(123)).toEqual({
			subagentSessionId: null,
			jobId: null,
		});
	});
});
