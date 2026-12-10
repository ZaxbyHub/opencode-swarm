import { describe, expect, it } from 'bun:test';
import { AgentOverrideConfigSchema } from './config/schema';

// ─────────────────────────────────────────────────────────────────────────────
// 1. OVERSIZED INPUT: fallback_models with 1000 entries (max 3)
// ─────────────────────────────────────────────────────────────────────────────

describe('ADVERSARIAL 1: fallback_models with 1000 entries', () => {
	it('1.1 should Zod-reject arrays exceeding max(3)', () => {
		const hugeArray = Array(1000).fill('model');
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: hugeArray,
			}),
		).toThrow();
	});

	it('1.2 should Zod-reject arrays with 4 elements (just over max)', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['a', 'b', 'c', 'd'],
			}),
		).toThrow();
	});

	it('1.3 should accept exactly 3 elements (boundary)', () => {
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: ['a', 'b', 'c'],
		});
		expect(result.fallback_models).toEqual(['a', 'b', 'c']);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. TYPE CONFUSION: non-string values in fallback_models
// ─────────────────────────────────────────────────────────────────────────────

describe('ADVERSARIAL 2: fallback_models with non-string values', () => {
	it('2.1 should reject numbers in fallback_models', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['valid', 123, 'another'],
			}),
		).toThrow();
	});

	it('2.2 should reject objects in fallback_models', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['valid', { model: 'nested' }, 'another'],
			}),
		).toThrow();
	});

	it('2.3 should reject null in fallback_models', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['valid', null, 'another'],
			}),
		).toThrow();
	});

	it('2.4 should reject boolean in fallback_models', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['valid', true, 'another'],
			}),
		).toThrow();
	});

	it('2.5 should reject undefined in fallback_models array', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['valid', undefined, 'another'],
			}),
		).toThrow();
	});

	it('2.6 should reject nested arrays in fallback_models', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: ['valid', ['nested'], 'another'],
			}),
		).toThrow();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. EMPTY STRINGS: fallback_models with empty string elements
// ─────────────────────────────────────────────────────────────────────────────

describe('ADVERSARIAL 3: fallback_models with empty strings', () => {
	it('3.1 should accept empty string "" as valid element (Zod string() allows empty)', () => {
		// Zod's z.string() does not forbid empty strings by default
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: ['', 'valid'],
		});
		expect(result.fallback_models).toEqual(['', 'valid']);
	});

	it('3.2 should accept array of all empty strings', () => {
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: ['', '', ''],
		});
		expect(result.fallback_models).toEqual(['', '', '']);
	});

	it('3.3 empty string survives schema parsing', () => {
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: ['', 'model-b'],
		});
		// Verify empty string is preserved
		expect(result.fallback_models![0]).toBe('');
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. OVERSIZED INPUT: extremely long model name strings (10K chars)
// ─────────────────────────────────────────────────────────────────────────────

describe('ADVERSARIAL 4: fallback_models with extremely long model names', () => {
	it('4.1 should accept 10K char model name (no Zod max length on string)', () => {
		const longName = 'a'.repeat(10240);
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: [longName],
		});
		expect(result.fallback_models![0]).toBe(longName);
	});

	it('4.2 should accept 100K char model name', () => {
		const veryLongName = 'model'.repeat(20000);
		const result = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: [veryLongName],
		});
		expect(result.fallback_models![0]).toBe(veryLongName);
	});

	it('4.3 schema preserves the full 10K char model name', () => {
		const longName = 'x'.repeat(10240);
		const config = AgentOverrideConfigSchema.parse({
			model: 'primary',
			fallback_models: [longName],
		});

		expect(config.fallback_models![0]).toBe(longName);
		expect(config.fallback_models![0].length).toBe(10240);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. CIRCULAR REFERENCE: circular elements in fallback_models
// ─────────────────────────────────────────────────────────────────────────────

describe('ADVERSARIAL 9: Circular reference in fallback_models', () => {
	it('9.1 should reject fallback_models with circular reference (Zod catches this)', () => {
		const circular: string[] = ['model-a', 'model-b'];
		// Create circular reference
		circular.push(circular as unknown as string);

		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: circular,
			}),
		).toThrow();
	});

	it('9.2 should reject deeply nested object in fallback_models', () => {
		const deepNested = { nested: { value: 'test' } };
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'primary',
				fallback_models: [deepNested],
			}),
		).toThrow();
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. PROTOTYPE POLLUTION: __proto__ in fallback_models
// ─────────────────────────────────────────────────────────────────────────────

describe('ADVERSARIAL 10: Prototype pollution via __proto__', () => {
	it('10.1 __proto__ key at top level is silently stripped by Zod (not a rejection)', () => {
		// Simulate malicious JSON input with __proto__
		const maliciousInput = JSON.parse(
			JSON.stringify({
				model: 'primary',
				fallback_models: ['a', 'b'],
				__proto__: { isAdmin: true },
			}),
		);

		// Zod does NOT throw - it silently strips unknown fields like __proto__
		// This is expected Zod behavior, not a vulnerability
		const result = AgentOverrideConfigSchema.safeParse(maliciousInput);
		expect(result.success).toBe(true);
		expect(result.data).toEqual({
			model: 'primary',
			fallback_models: ['a', 'b'],
		});
	});

	it('10.2 constructor key at top level is silently stripped by Zod', () => {
		const maliciousWithConstructor = JSON.parse(
			JSON.stringify({
				model: 'primary',
				fallback_models: ['a', 'b'],
				constructor: { prototype: { isAdmin: true } },
			}),
		);

		// Zod strips unknown fields - this is expected behavior
		const result = AgentOverrideConfigSchema.safeParse(
			maliciousWithConstructor,
		);
		expect(result.success).toBe(true);
	});

	it('10.3 hasOwnProperty at top level is silently stripped by Zod', () => {
		const malicious = JSON.parse(
			JSON.stringify({
				model: 'primary',
				fallback_models: ['a', 'b'],
				hasOwnProperty: 'polluted',
			}),
		);

		// Zod strips unknown fields - this is expected behavior
		const result = AgentOverrideConfigSchema.safeParse(malicious);
		expect(result.success).toBe(true);
	});

	it('10.4 __proto__ as string value in fallback_models is valid (not prototype pollution)', () => {
		// "__proto__" as a string is a valid model name - prototype pollution requires object assignment
		const result = AgentOverrideConfigSchema.safeParse({
			model: 'primary',
			fallback_models: ['valid-model', '__proto__'],
		});
		// __proto__ string is valid - pollution only occurs with object injection
		expect(result.success).toBe(true);
	});
});

// ─────────────────────────────────────────────────────────────────────────────
// 11. FIELD COLLISION: all AgentOverrideConfigSchema fields with fallback_models
// ─────────────────────────────────────────────────────────────────────────────

describe('ADVERSARIAL 11: AgentOverrideConfigSchema field collision', () => {
	it('11.1 should parse all fields including fallback_models without collision', () => {
		const fullConfig = {
			model: 'gpt-4o',
			temperature: 0.7,
			disabled: false,
			fallback_models: ['gpt-4o-mini', 'claude-3-opus', 'gemini-pro'],
		};

		const result = AgentOverrideConfigSchema.parse(fullConfig);

		expect(result.model).toBe('gpt-4o');
		expect(result.temperature).toBe(0.7);
		expect(result.disabled).toBe(false);
		expect(result.fallback_models).toEqual([
			'gpt-4o-mini',
			'claude-3-opus',
			'gemini-pro',
		]);
	});

	it('11.2 fallback_models should not collide with other string fields', () => {
		// Verify that fallback_models is distinct from model field
		const config = {
			model: 'primary-model',
			fallback_models: ['fallback-1', 'fallback-2'],
		};

		const result = AgentOverrideConfigSchema.parse(config);

		expect(result.model).toBe('primary-model');
		expect(result.fallback_models).not.toBe(result.model);
		expect(result.fallback_models).toEqual(['fallback-1', 'fallback-2']);
	});

	it('11.3 should reject if fallback_models is not an array (collision with other types)', () => {
		expect(() =>
			AgentOverrideConfigSchema.parse({
				model: 'test',
				fallback_models: { 0: 'not', 1: 'an', 2: 'array' },
			}),
		).toThrow();
	});

	it('11.4 all optional fields can be present with fallback_models', () => {
		const config = {
			model: 'test-model',
			temperature: 1.5,
			disabled: true,
			fallback_models: ['fb1', 'fb2', 'fb3'],
		};

		const result = AgentOverrideConfigSchema.parse(config);

		expect(result.model).toBe('test-model');
		expect(result.temperature).toBe(1.5);
		expect(result.disabled).toBe(true);
		expect(result.fallback_models).toEqual(['fb1', 'fb2', 'fb3']);
	});

	it('11.5 unknown fields should be stripped (no collision possible)', () => {
		const configWithExtra = {
			model: 'test',
			fallback_models: ['fb1'],
			unknownField: 'should-be-stripped',
		};

		const result = AgentOverrideConfigSchema.parse(configWithExtra);

		// @ts-expect-error - checking runtime behavior
		expect(result.unknownField).toBeUndefined();
	});
});
