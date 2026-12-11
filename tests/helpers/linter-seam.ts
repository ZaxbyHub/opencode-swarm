/**
 * Hermetic lint-seam installer for pre-check-batch tests that replace
 * `src/tools/lint` via mock.module.
 *
 * Installs the three lint entries on the pre-check-batch `_internals` seam
 * and registers an afterAll that restores the ORIGINALS captured when this
 * module was first imported (before any test mutates the seam), so the
 * replacement cannot leak into later files in the same bun process.
 */
import { afterAll } from 'bun:test';
import { _internals } from '../../src/tools/pre-check-batch';

const realDetectResolvedLinter = _internals.detectResolvedLinter;
const realDetectAdditionalLinter = _internals.detectAdditionalLinter;
const realRunAdditionalLint = _internals.runAdditionalLint;

// Default to "no additional linter" so no-linter tests keep ran:false.
const detectAdditionalLinter = () => null;
const runAdditionalLint = async () => ({
	success: true as const,
	mode: 'check' as const,
	linter: 'ruff' as const,
	command: ['ruff', 'check', '.'],
	exitCode: 0,
	output: '',
	message: 'No issues found',
});

export const lintSeam = {
	/**
	 * Install the seam (restored in afterAll) and return the lint-module
	 * entries to spread into the mock.module('.../tools/lint') factory.
	 */
	install(detectResolvedLinter: typeof _internals.detectResolvedLinter) {
		_internals.detectResolvedLinter = detectResolvedLinter;
		_internals.detectAdditionalLinter = detectAdditionalLinter;
		_internals.runAdditionalLint = runAdditionalLint;
		afterAll(() => {
			_internals.detectResolvedLinter = realDetectResolvedLinter;
			_internals.detectAdditionalLinter = realDetectAdditionalLinter;
			_internals.runAdditionalLint = realRunAdditionalLint;
		});
		return { detectResolvedLinter, detectAdditionalLinter, runAdditionalLint };
	},
};
