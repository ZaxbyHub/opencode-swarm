/**
 * LLM-based mutation patch generator.
 *
 * Uses the opencode SDK to call an LLM session and generate mutation testing patches
 * for specified source files. Produces MutationPatch[] for use by executeMutationSuite.
 */

import type { ToolContext } from '@opencode-ai/plugin';
import { throwIfProviderMessageError } from '../failures/provider-message-error';
import { swarmState } from '../state.js';
import { teardownEphemeralSession } from '../utils/ephemeral-session-teardown.js';
import * as logger from '../utils/logger.js';
import { dispatchWithModelFallback } from '../utils/model-dispatch-fallback.js';
import {
	isCloudflareFallbackError,
	isTransientProviderError,
} from '../utils/provider-error-classification.js';
import { withTimeoutSignal } from '../utils/timeout.js';
import type { MutationPatch } from './engine.js';

const MUTATION_GENERATOR_TOTAL_TIMEOUT_MS = 60_000;
const MUTATION_GENERATOR_MAX_RETRIES = 2;

/** Slugify a string for use in mutation IDs */
function slugify(str: string): string {
	return str.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_');
}

/**
 * Strip control characters and quotes from a filename before inserting into
 * an LLM prompt. This is a defence-in-depth measure against prompt injection
 * via attacker-controlled filenames.
 */
function sanitizeFilename(filename: string): string {
	// Remove ASCII control characters (0x00–0x1F, 0x7F) and common quote chars
	// that could be used to break out of the prompt context.
	return filename.replace(/[\p{Cc}"'`]/gu, '_');
}

/**
 * Extract a JSON array substring from an LLM response that may include
 * markdown code fences or natural-language preamble/postamble text.
 *
 * Handles the three most common non-compliant LLM response patterns:
 *   1. Markdown-fenced:  ```json\n[...]\n```
 *   2. Prefixed prose:   "Here are the mutations:\n[...]"
 *   3. Plain JSON:       "[...]"
 */
function extractJsonArray(text: string): string {
	const trimmed = text.trim();
	// Try markdown code fence first (```json ... ``` or ``` ... ```)
	const fenceMatch = trimmed.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
	if (fenceMatch) return fenceMatch[1].trim();
	// Find a '[' that starts a JSON value (object '{', nested array '[', string '"',
	// number '0-9', boolean 't'/'f', null 'n', or empty array ']').
	// This skips bare-word brackets like [off-by-one] in surrounding prose.
	const start = trimmed.search(/\[\s*[{["0-9\]tfn]/);
	const end = trimmed.lastIndexOf(']');
	if (start !== -1 && end > start) return trimmed.slice(start, end + 1);
	return trimmed;
}

/**
 * Generate mutation testing patches for the given source files using an LLM.
 *
 * @param files - Array of file paths to generate mutations for
 * @param ctx - Optional ToolContext providing sessionID and directory
 * @returns Promise<MutationPatch[]> array of mutation patches, never throws
 */
export async function generateMutants(
	files: string[],
	ctx?: ToolContext,
): Promise<MutationPatch[]> {
	// Graceful fallback: no ToolContext means no LLM access
	if (!ctx) {
		logger.log(
			'[generateMutants] No ToolContext — cannot call LLM; returning empty patch set',
		);
		return [];
	}

	// Graceful fallback: no opencodeClient available
	const client = swarmState.opencodeClient;
	if (!client) {
		logger.log(
			'[generateMutants] opencodeClient not available; returning empty patch set',
		);
		return [];
	}

	const directory = ctx.directory ?? process.cwd();
	let ephemeralSessionId: string | undefined;
	const promptController = new AbortController();

	/** Best-effort session teardown — never throws.
	 *  Aborts any in-flight prompt fetch, then awaits a graceful server-side
	 *  `session.abort()` (so OpenCode flushes the final part/message) before the
	 *  cascade-delete (#2123). */
	const cleanup = async (): Promise<void> => {
		promptController.abort();
		if (ephemeralSessionId) {
			const id = ephemeralSessionId;
			ephemeralSessionId = undefined;
			await teardownEphemeralSession(client.session, id);
		}
	};

	try {
		// 1. Create ephemeral session scoped to project directory.
		// Bind to the calling session as parent so OpenCode treats this as
		// a child session and does not persist it as a new root in the TUI.
		const createResult = await client.session.create({
			...(ctx?.sessionID
				? {
						body: {
							parentID: ctx.sessionID,
							title: 'mutation_generator background',
						},
					}
				: {}),
			query: { directory },
		});
		if (!createResult.data) {
			logger.log(
				`[generateMutants] Failed to create session: ${JSON.stringify(createResult.error)}; returning empty patch set`,
			);
			return [];
		}
		ephemeralSessionId = createResult.data.id;

		// 2. Prompt the LLM to generate mutation patches
		const mutationTypes = [
			'off-by-one',
			'null-substitution',
			'operator-swap',
			'guard-removal',
			'branch-swap',
			'side-effect-deletion',
		].join(', ');

		const promptText = `Generate mutation testing patches for the following files: ${files.map(sanitizeFilename).join(', ')}

Return a JSON array where each element has:
{ id, filePath, functionName, mutationType, patch, lineNumber }

- id: unique string like "mut-001"
- mutationType: one of: ${mutationTypes}
- patch: unified diff format (--- a/file\\n+++ a/file\\n@@ ... @@\\n-old\\n+new)
- Generate 3-5 mutations per function

Return ONLY a valid JSON array. No markdown, no code fences, no explanation. Start your response with [ and end with ].`;

		const startedAt = Date.now();
		const dispatched = await dispatchWithModelFallback({
			dispatch: async (_model, context) => {
				const result = await withTimeoutSignal(
					(signal) =>
						client.session.prompt({
							path: { id: ephemeralSessionId! },
							body: {
								// Host-default non-role request: no agent + no model override.
								agent: undefined,
								tools: { write: false, edit: false, patch: false },
								parts: [{ type: 'text', text: promptText }],
							},
							signal: signal,
						}),
					context.remainingMs ?? MUTATION_GENERATOR_TOTAL_TIMEOUT_MS,
					new Error(
						`generateMutants prompt timed out after ${context.remainingMs ?? MUTATION_GENERATOR_TOTAL_TIMEOUT_MS}ms`,
					),
				);
				// A provider refusal/failure is HTTP 200 with `info.error` and no
				// text: throw so the transient retry sees it (a permanent one ends
				// in the outer catch's empty patch set, with the cause logged).
				throwIfProviderMessageError(
					'generateMutants prompt provider error',
					result.data?.info,
				);
				return result;
			},
			classify: (error) => {
				const message = error instanceof Error ? error.message : String(error);
				return !isCloudflareFallbackError(message) &&
					isTransientProviderError(message)
					? 'transient'
					: 'permanent';
			},
			maxTransientRetriesPerModel: MUTATION_GENERATOR_MAX_RETRIES,
			backoffMs: () => 0,
			maxAttempts: MUTATION_GENERATOR_MAX_RETRIES + 1,
			deadlineAtMs: startedAt + MUTATION_GENERATOR_TOTAL_TIMEOUT_MS,
		});
		const promptResult = dispatched.result;

		if (!promptResult.data) {
			logger.log(
				`[generateMutants] LLM prompt failed: ${JSON.stringify(promptResult.error)}; returning empty patch set`,
			);
			return [];
		}

		// 3. Extract text parts from response
		const textParts = promptResult.data.parts.filter(
			(p): p is typeof p & { text: string } => p.type === 'text',
		);
		const rawText = textParts.map((p) => p.text).join('\n');

		// 4. Parse JSON response — strip markdown fences and prose preamble first
		let parsed: unknown;
		try {
			parsed = JSON.parse(extractJsonArray(rawText));
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const hint =
				msg.includes('EOF') || msg.includes('Unexpected end')
					? ' (response appears truncated — LLM may have hit an output token limit)'
					: '';
			logger.log(
				`[generateMutants] Failed to parse LLM response as MutationPatch[]: ${msg}${hint}; returning empty patch set`,
			);
			return [];
		}

		// 5. Validate structure
		if (!Array.isArray(parsed) || parsed.length === 0) {
			return [];
		}

		// 6. Normalize and validate each patch
		const patches: MutationPatch[] = [];
		for (const item of parsed) {
			if (
				typeof item !== 'object' ||
				item === null ||
				typeof item.filePath !== 'string' ||
				typeof item.functionName !== 'string' ||
				typeof item.mutationType !== 'string' ||
				typeof item.patch !== 'string'
			) {
				continue;
			}

			const mutationType = item.mutationType;
			const fileSlug = slugify(item.filePath);
			const fnSlug = slugify(item.functionName);
			const typeSlug = slugify(mutationType);

			// Generate unique ID if not provided or doesn't match expected format
			const idStr = typeof item.id === 'string' ? item.id : '';
			const id = idStr.startsWith('mut-')
				? idStr
				: `mut-${fileSlug}-${fnSlug}-${typeSlug}-${String(patches.length + 1).padStart(3, '0')}`;

			patches.push({
				id,
				filePath: item.filePath,
				functionName: item.functionName,
				mutationType,
				patch: item.patch,
				lineNumber:
					typeof item.lineNumber === 'number' ? item.lineNumber : undefined,
			});
		}

		return patches;
	} catch (error) {
		logger.log(
			`[generateMutants] LLM call failed: ${error instanceof Error ? error.message : String(error)}; returning empty patch set`,
		);
		return [];
	} finally {
		await cleanup();
	}
}
