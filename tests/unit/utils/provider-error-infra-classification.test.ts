/**
 * isInfraTransientProviderError: NARROW classifier used only for the task
 * retry circuit's infrastructure exemption. Permanent failures
 * (model unavailable/not found, quota/billing) and bare numbers in prose
 * must be false even where isTransientProviderError is true.
 */
import { describe, expect, test } from 'bun:test';
import {
	isInfraTransientProviderError,
	isTransientProviderError,
} from '../../../src/utils/provider-error-classification';

describe('isInfraTransientProviderError', () => {
	for (const text of [
		'ECONNREFUSED: Unable to connect. Is the computer able to access the url?',
		'read ECONNRESET',
		'connect ETIMEDOUT 10.0.0.1:443',
		'getaddrinfo ENOTFOUND api.example.com',
		'getaddrinfo EAI_AGAIN api.example.com',
		'HTTP 503 Service Unavailable',
		'status: 502',
		'{"statusCode":529}',
		'429 Too Many Requests',
		'rate limit exceeded (429), retry later',
		'The model is overloaded, try again',
		'Provider temporarily unavailable',
		'HTTP 504: gateway timeout while streaming',
	]) {
		test(`transient: ${text}`, () => {
			expect(isInfraTransientProviderError(text)).toBe(true);
		});
	}

	for (const text of [
		'',
		'Model unavailable: claude-retired',
		'ModelUnavailableError',
		'Error: model not found: gpt-9',
		'insufficient credits',
		'402 Payment Required',
		'You exceeded your current quota',
		'usage limit reached',
		'expected 5000 rows',
		'ruff reported 500 violations',
		'processed 429 files',
		'Stage A pre-check failed: 503 lines too long',
		'ECONNREFUSEDX is not a code',
		'multiple system messages are not supported',
		// Mixed text: a permanent marker beside a transient-looking one must
		// still fail closed (the exclusions run before the infra patterns).
		'Model unavailable: upstream overloaded',
		'insufficient quota: HTTP 429 too many requests',
		'multiple system messages are not supported (HTTP 500)',
		'Error: model not found: gpt-9 (status: 503)',
	]) {
		test(`not infra-transient: ${JSON.stringify(text)}`, () => {
			expect(isInfraTransientProviderError(text)).toBe(false);
		});
	}

	test('isTransientProviderError behavior is unchanged for permanent patterns', () => {
		expect(isTransientProviderError('Model unavailable: x')).toBe(true);
		expect(isTransientProviderError('insufficient credits')).toBe(true);
		expect(isTransientProviderError('ruff reported 500 violations')).toBe(true);
	});
});
