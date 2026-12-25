import { expect, test } from 'bun:test';
import { classifyProviderFailure } from '../../../src/failures/invocation-failure';
import {
	providerMessageErrorToError,
	readProviderMessageError,
} from '../../../src/failures/provider-message-error';
import { dispatchWithModelFallback } from '../../../src/utils/model-dispatch-fallback';
import {
	isInfraTransientProviderError,
	isTransientProviderError,
} from '../../../src/utils/provider-error-classification';

const quota =
	"AI.Error: AiError: AiError: you have used up your daily free allocation of 10,000 neurons, please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.";
const unavailable =
	'AI.Error: AiError: Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan:';

const cases = [
	['C1', quota, 'provider.quota_billing'],
	['C2', unavailable, 'provider.unavailable'],
] as const;

for (const [checkId, message, category] of cases) {
	test(
		checkId + ' classifies a statusless Workers AI message for fallback',
		() => {
			const snapshot = readProviderMessageError({
				error: { name: 'AiError', data: { message } },
			});
			if (!snapshot) throw new Error('expected a provider error snapshot');
			expect(snapshot.category).toBe(category);
			expect(snapshot.retryClass).toBe('retry_fallback');
			expect(snapshot.statusCode).toBeUndefined();
			expect(
				classifyProviderFailure(
					providerMessageErrorToError('Dispatch failed', snapshot),
				),
			).toMatchObject({
				source: 'provider',
				category,
				retryClass: 'retry_fallback',
			});
		},
	);
}

for (const [name, message] of [
	['quota exhaustion', quota],
	['unavailable model', unavailable],
] as const) {
	test(
		'C3 advances the configured fallback after Workers AI ' + name,
		async () => {
			const attempts: (string | undefined)[] = [];
			let failure: unknown;
			try {
				await dispatchWithModelFallback({
					dispatch: async (model) => {
						attempts.push(model?.providerID);
						if (!model) throw new Error(message);
						return 'completed';
					},
					resolveFallback: (index) =>
						index === 1 ? 'example/available' : null,
					classify: (error) =>
						error instanceof Error && isTransientProviderError(error.message)
							? 'transient'
							: 'permanent',
					maxTransientRetriesPerModel: 0,
				});
			} catch (error) {
				failure = error;
			}
			expect(attempts).toEqual([undefined, 'example']);
			expect(failure).toBeUndefined();
		},
	);
}

test('C4 preserves unrelated text, explicit auth status and transient accounting', () => {
	for (const message of [
		'This report describes the daily free allocation and neurons.',
		'Model inventory is not available on the free plan.',
	]) {
		expect(classifyProviderFailure(message).category).toBe('provider.unknown');
		expect(isTransientProviderError(message)).toBe(false);
	}
	expect(
		classifyProviderFailure({ status: 403, message: unavailable }),
	).toMatchObject({
		category: 'provider.authentication_configuration',
		retryClass: 'operator_action',
	});
	expect(classifyProviderFailure('Content policy violation')).toMatchObject({
		category: 'provider.content_policy',
		retryClass: 'do_not_retry',
	});
	expect(
		classifyProviderFailure({ status: 429, message: 'rate limit' }),
	).toMatchObject({
		category: 'provider.rate_limit',
		retryClass: 'retry_same',
	});
	for (const [, message] of cases) {
		expect(isInfraTransientProviderError(message)).toBe(false);
	}
});
