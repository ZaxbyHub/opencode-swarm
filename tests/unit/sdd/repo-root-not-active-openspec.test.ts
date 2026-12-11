/**
 * Guard: the repository's own root must never resolve as an active SDD
 * effective spec (PR #4137).
 *
 * The repo commits a root `openspec/` tree. An unarchived change under
 * `openspec/changes/<id>/` (or a spec under `openspec/specs/`) makes
 * readEffectiveSpecSync(<repo root>) return an OpenSpec spec, which silently
 * changes preflight req_coverage, the drift gate and `/swarm sdd status` when
 * run from the repo root. Completed changes must be archived under
 * `openspec/changes/archive/`.
 */
import { describe, expect, test } from 'bun:test';
import * as path from 'node:path';
import {
	buildOpenSpecProjectionSync,
	readEffectiveSpecSync,
	SDD_SOURCE_ENV_VAR,
} from '../../../src/sdd/effective-spec';

const REPO_ROOT = path.resolve(import.meta.dir, '..', '..', '..');

describe('repository root is not an active SDD spec', () => {
	// Host- and config-independent: inspects only the committed openspec/ tree.
	test('the committed openspec/ tree projects no active spec', () => {
		const projection = buildOpenSpecProjectionSync(REPO_ROOT);
		expect(
			projection,
			`openspec/ projects an active spec from ${JSON.stringify(projection?.sourcePaths)}. Archive completed OpenSpec changes under openspec/changes/archive/<date>-<id>/ and do not add specs under openspec/specs/ or non-archived openspec/changes/*.`,
		).toBeNull();
	});

	// A local, gitignored `.swarm/spec.md` (dogfooding swarm in this checkout)
	// legitimately resolves as source `swarm`; only the committed OpenSpec tree
	// is guarded here.
	test('readEffectiveSpecSync(repo root) is never an OpenSpec projection', () => {
		const saved = process.env[SDD_SOURCE_ENV_VAR];
		delete process.env[SDD_SOURCE_ENV_VAR];
		try {
			const spec = readEffectiveSpecSync(REPO_ROOT);
			const detail = spec
				? ` Active source=${spec.source}, paths=${JSON.stringify(spec.sourcePaths)}.`
				: '';
			expect(
				spec?.source ?? null,
				`The repo root resolved as an active OpenSpec spec.${detail} Archive completed OpenSpec changes under openspec/changes/archive/<date>-<id>/ and do not add specs under openspec/specs/ or non-archived openspec/changes/*.`,
			).not.toBe('openspec_projection');
		} finally {
			if (saved === undefined) delete process.env[SDD_SOURCE_ENV_VAR];
			else process.env[SDD_SOURCE_ENV_VAR] = saved;
		}
	});
});
