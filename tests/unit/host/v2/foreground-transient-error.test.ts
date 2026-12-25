import { describe, expect, test } from 'bun:test';
import {
	markForegroundTransientError,
	takeForegroundTransientError,
} from '../../../../src/host/v2/foreground-transient-error';
import { isV2HostTransientProviderError } from '../../../../src/utils/provider-error-classification';

describe('foreground v2 host error provenance (#4233)', () => {
	test('keeps the host diagnostic on the original result for one settlement', () => {
		const message = 'Service Unavailable';
		const output = { state: 'error', output: message };
		markForegroundTransientError(output, message);
		expect(takeForegroundTransientError({ ...output })).toBe(false);
		expect(takeForegroundTransientError(output)).toBe(true);
		expect(takeForegroundTransientError(output)).toBe(false);
	});

	test('changed output and normal completion keep their current accounting', () => {
		const message = 'Service Unavailable';
		const output = { state: 'error', output: message };
		markForegroundTransientError(output, message);
		output.output = 'Worktree result did not match the requested target';
		expect(takeForegroundTransientError(output)).toBe(false);

		const completed = { state: 'completed', output: message };
		markForegroundTransientError(completed, message);
		expect(takeForegroundTransientError(completed)).toBe(false);
	});

	for (const message of [
		'ECONNREFUSED',
		'HTTP 503 Service Unavailable',
		'Rate limit HTTP 429',
		'Gateway timeout',
	]) {
		test(`recognizes the bounded host diagnostic ${message}`, () => {
			expect(isV2HostTransientProviderError(message)).toBe(true);
		});
	}

	for (const message of [
		'Model unavailable: sample-model',
		'HTTP 401 Unauthorized',
		'HTTP 403 Permission denied',
		'Quota exceeded',
		'Invalid request',
	]) {
		test(`keeps normal retry accounting for ${message}`, () => {
			expect(isV2HostTransientProviderError(message)).toBe(false);
		});
	}
});
