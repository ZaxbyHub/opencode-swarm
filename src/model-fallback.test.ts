import { describe, expect, it } from 'bun:test';
import { AgentOverrideConfigSchema } from './config/schema';

describe('AgentOverrideConfigSchema fallback_models field', () => {
	it('1.1 parse with model only (no fallback_models) succeeds', () => {
		const result = AgentOverrideConfigSchema.parse({ model: 'test-model' });
		expect(result.model).toBe('test-model');
		expect(result.fallback_models).toBeUndefined();
	});

	it('1.2 parse with two fallback models succeeds', () => {
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: ['fallback-a', 'fallback-b'],
		});
		expect(result.model).toBe('primary');
		expect(result.fallback_models).toEqual(['fallback-a', 'fallback-b']);
	});

	it('1.3 parse with three fallback models (max) succeeds', () => {
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: ['a', 'b', 'c'],
		});
		expect(result.fallback_models).toEqual(['a', 'b', 'c']);
	});

	it('1.4 parse with four fallback models FAILS (max 3)', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['a', 'b', 'c', 'd'],
			}),
		).toThrow();
	});

	it('1.5 parse with empty array succeeds', () => {
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: [],
		});
		expect(result.fallback_models).toEqual([]);
	});

	it('1.6 parse with single fallback model succeeds', () => {
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: ['only-one'],
		});
		expect(result.fallback_models).toEqual(['only-one']);
	});

	it('1.7 parse with undefined fallback_models (missing) succeeds', () => {
		const result = AgentOverrideConfigSchema.parse({ model: 'test' });
		expect(result.fallback_models).toBeUndefined();
	});

	it('1.8 parse with non-array fallback_models FAILS', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'test',
				fallback_models: 'not-an-array',
			}),
		).toThrow();
	});

	it('1.9 parse with non-string elements in fallback_models FAILS', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'test',
				fallback_models: ['valid', 123, 'another'],
			}),
		).toThrow();
	});
});
