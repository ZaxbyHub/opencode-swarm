import { describe, expect, it } from 'bun:test';
import { classifyProviderFailure } from '../../../src/failures/invocation-failure';
import { readProviderMessageError } from '../../../src/failures/provider-message-error';
import {
	isInfraTransientProviderError,
	isStickyModelError,
} from '../../../src/utils/provider-error-classification';

const quota = 'You have used up your daily free allocation of 10,000 neurons.';
const unavailable =
	'Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan';

describe('Cloudflare Workers AI fallback and infrastructure accounting (#4288)', () => {
	for (const message of [
		'You have used up your daily free allocation of 10,000 neurons.',
		'Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan',
	]) {
		it(`keeps the fallback sticky and charges mixed infrastructure failures: ${message}`, () => {
			expect(isStickyModelError(message)).toBe(true);
			for (const signal of [
				'HTTP 429',
				'HTTP 503',
				'ECONNRESET',
				'overloaded',
			]) {
				expect(isInfraTransientProviderError(signal)).toBe(true);
				expect(isInfraTransientProviderError(`${signal} ${message}`)).toBe(
					false,
				);
			}
		});
	}
});

it('keeps explicit structured authentication status ahead of the model restriction', () => {
	expect(
		classifyProviderFailure({ status: 403, message: unavailable }),
	).toMatchObject({
		category: 'provider.authentication_configuration',
		retryClass: 'operator_action',
	});
	expect(classifyProviderFailure(`403 ${unavailable}`)).toMatchObject({
		category: 'provider.unavailable',
		retryClass: 'retry_fallback',
	});
});

it('keeps the quota classification in the rate-limit envelope', () => {
	expect(
		readProviderMessageError({
			error: {
				name: 'AI.Error.RateLimit',
				data: { statusCode: 429, message: quota },
			},
		}),
	).toMatchObject({
		category: 'provider.quota_billing',
		retryClass: 'retry_fallback',
	});
	expect(isStickyModelError('connection timeout')).toBe(false);
});
