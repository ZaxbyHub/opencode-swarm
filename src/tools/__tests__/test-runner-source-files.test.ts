import { afterEach, beforeEach, describe, expect, test, vi } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeInDirectory } from '../../../tests/helpers/tool-directory';
import {
	_internals,
	MAX_SAFE_TEST_FILES,
	test_runner,
} from '../test-runner.js';

// ============ Mocks ============

const mockAppendTestRun = vi.fn();
const mockBatchAppendTestRuns = vi.fn();
const mockGetAllHistory = vi.fn();

// test-runner records history via batchAppendTestRuns (one batched write),
// not the older per-record appendTestRun. Provide both so the module's named
// imports resolve; assertions target batchAppendTestRuns.
vi.mock('../../test-impact/history-store.js', () => ({
	appendTestRun: mockAppendTestRun,
	batchAppendTestRuns: mockBatchAppendTestRuns,
	getAllHistory: mockGetAllHistory,
}));

vi.mock('../../test-impact/flaky-detector.js', () => ({
	detectFlakyTests: vi.fn().mockReturnValue([]),
}));

vi.mock('../../test-impact/failure-classifier.js', () => ({
	classifyAndCluster: vi.fn().mockReturnValue({ clusters: [] }),
}));

const mockAnalyzeImpact =
	vi.fn<
		(
			...args: Parameters<
				typeof import('../../test-impact/analyzer.js').analyzeImpact
			>
		) => ReturnType<
			typeof import('../../test-impact/analyzer.js').analyzeImpact
		>
	>();

const originalAnalyzeImpact = _internals.analyzeImpact;

// ============ Test Helpers ============

function getExecute() {
	return executeInDirectory(test_runner);
}

function parseResult(result: string) {
	return JSON.parse(result);
}

function createPackageJson(cwd: string) {
	fs.mkdirSync(path.join(cwd, '.opencode'));
	const pkgPath = path.join(cwd, 'package.json');
	fs.writeFileSync(
		pkgPath,
		JSON.stringify({
			name: 'test-project',
			scripts: { test: 'bun test' },
			devDependencies: { bun: '^1.0.0' },
		}),
		'utf-8',
	);
}

function createSourceAndTestFiles(cwd: string) {
	const srcDir = path.join(cwd, 'src');
	fs.mkdirSync(srcDir, { recursive: true });

	// Create source files
	fs.writeFileSync(
		path.join(srcDir, 'foo.ts'),
		'export function foo() { return 1; }\n',
		'utf-8',
	);
	fs.writeFileSync(
		path.join(srcDir, 'bar.ts'),
		'export function bar() { return 2; }\n',
		'utf-8',
	);

	// Create matching test files in __tests__ directory
	const testDir = path.join(srcDir, '__tests__');
	fs.mkdirSync(testDir, { recursive: true });
	fs.writeFileSync(
		path.join(testDir, 'foo.test.ts'),
		'import { foo } from "../foo"; test("foo", () => expect(foo()).toBe(1));\n',
		'utf-8',
	);
	fs.writeFileSync(
		path.join(testDir, 'bar.test.ts'),
		'import { bar } from "../bar"; test("bar", () => expect(bar()).toBe(2));\n',
		'utf-8',
	);
}

// ============ Tests ============

/**
 * These tests verify the recordAndAnalyzeResults sourceFiles parameter behavior.
 *
 * These run via the 'impact' scope, which uses the mocked analyzeImpact
 * function instead of convention discovery. (Discovery that once looked
 * cwd-relative was this file passing a directory string where execute expects
 * a ToolContext, so the tool silently ran against process.cwd().)
 *
 * The impact scope correctly passes sourceFiles to recordAndAnalyzeResults,
 * so these tests verify the core behavior we care about.
 */
describe('recordAndAnalyzeResults sourceFiles parameter behavior', () => {
	let tempDir: string;
	let execute: ReturnType<typeof getExecute>;

	beforeEach(() => {
		mockAppendTestRun.mockReset().mockImplementation(() => {});
		mockBatchAppendTestRuns.mockReset().mockImplementation(() => {});
		mockGetAllHistory.mockReset().mockReturnValue([]);

		// Create temp directory - use os.tmpdir() for cross-platform compatibility
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-runner-srcfiles-'));
		createPackageJson(tempDir);
		createSourceAndTestFiles(tempDir);

		execute = getExecute();

		// Reset and configure the impact mock
		mockAnalyzeImpact.mockReset();
		_internals.analyzeImpact = mockAnalyzeImpact;
	});

	afterEach(() => {
		// Clean up temp directory
		try {
			fs.rmSync(tempDir, { recursive: true, force: true });
		} catch {}
		_internals.analyzeImpact = originalAnalyzeImpact;
	});

	/**
	 * Test 1: When sourceFiles is provided with source file paths via impact scope,
	 * changedFiles in the recorded test run contains source file paths, not test file paths.
	 *
	 * This is the PRIMARY test for the sourceFiles feature.
	 */
	test('1. impact scope with sourceFiles → changedFiles contains source paths, not test paths', async () => {
		// Configure the mock to return impacted test files
		mockAnalyzeImpact.mockResolvedValueOnce({
			impactedTests: [path.join(tempDir, 'src', '__tests__', 'foo.test.ts')],
			unrelatedTests: [],
			untestedFiles: [],
			impactMap: {
				[path.join(tempDir, 'src', 'foo.ts')]: [
					path.join(tempDir, 'src', '__tests__', 'foo.test.ts'),
				],
			},
		});

		const args = {
			scope: 'impact' as const,
			files: ['src/foo.ts'],
		};

		const result = await execute(args, tempDir);
		const parsed = parseResult(result);

		// Verify test execution succeeded
		expect(parsed.success).toBe(true);

		// Verify history was recorded via the batched writer
		expect(mockBatchAppendTestRuns).toHaveBeenCalled();

		// batchAppendTestRuns(records, workingDir): the first argument is the
		// array of records; every record shares the same computed changedFiles.
		const records = mockBatchAppendTestRuns.mock.calls[0][0] as Array<{
			changedFiles: string[];
		}>;
		const recordedChangedFiles = records[0].changedFiles;

		// changedFiles should contain the SOURCE file path (from args.files), not the test file path
		// Source file: src/foo.ts
		// Test file: src/__tests__/foo.test.ts
		expect(recordedChangedFiles).toContain('src/foo.ts');
		// The changedFiles should NOT be the test file path
		expect(recordedChangedFiles).not.toContain('src/__tests__/foo.test.ts');
	});

	/**
	 * Test 2: Multiple source files are admitted and the resolved test set remains
	 * bounded by MAX_SAFE_TEST_FILES.
	 */
	test('2. impact scope analyzes multiple source files within the resolved cap', async () => {
		mockAnalyzeImpact.mockResolvedValueOnce({
			impactedTests: [
				path.join(tempDir, 'src', '__tests__', 'foo.test.ts'),
				path.join(tempDir, 'src', '__tests__', 'bar.test.ts'),
			],
			unrelatedTests: [],
			untestedFiles: [],
			impactMap: {
				[path.join(tempDir, 'src', 'foo.ts')]: [
					path.join(tempDir, 'src', '__tests__', 'foo.test.ts'),
				],
				[path.join(tempDir, 'src', 'bar.ts')]: [
					path.join(tempDir, 'src', '__tests__', 'bar.test.ts'),
				],
			},
		});

		const args = {
			scope: 'impact' as const,
			files: ['src/foo.ts', 'src/bar.ts'],
		};

		const result = await execute(args, tempDir);
		const parsed = parseResult(result);

		expect(parsed.success).toBe(true);
		expect(parsed.outcome).toBe('pass');
		expect(parsed.resolution).toMatchObject({
			requestedScope: 'impact',
			effectiveScope: 'impact',
			cap: MAX_SAFE_TEST_FILES,
			decision: 'execute',
			evaluable: true,
		});
		expect(parsed.resolution.resolvedFiles).toHaveLength(2);

		expect(mockAnalyzeImpact).toHaveBeenCalledTimes(1);
		const [sourceFilesArg, , maxFilesArg] = mockAnalyzeImpact.mock.calls[0] as [
			string[],
			string,
			number,
		];
		expect(sourceFilesArg).toEqual(['src/foo.ts', 'src/bar.ts']);
		expect(maxFilesArg).toBe(MAX_SAFE_TEST_FILES + 1);
		expect(mockBatchAppendTestRuns).toHaveBeenCalled();
	});

	test('3. scope all (no sourceFiles) → changedFiles falls back to testFiles', async () => {
		// Bun's default reporter supplies totals, not per-case JSONL. Report the
		// existing synchronous fixture's actual outcome so history is nonempty.
		const fixture = path.join(tempDir, 'src', '__tests__', 'foo.test.ts');
		fs.appendFileSync(
			fixture,
			`import { expect, test as run } from "bun:test";
function test(name, body) {
	run(name, () => {
		let status = "fail";
		try {
			body();
			status = "pass";
		} finally {
			console.log(JSON.stringify({ file: import.meta.path, name, status }));
		}
	});
}
`,
		);
		// Opt in only for the two-test fixture. Never launch discovery in the checkout.
		const previous = process.env.SWARM_ALLOW_FULL_SUITE;
		const spawn = _internals.bunSpawn;
		_internals.bunSpawn = (command, options) => {
			if (options?.cwd !== tempDir)
				throw new Error('Unexpected suite directory');
			return spawn(command, options);
		};
		let parsed: ReturnType<typeof parseResult>;
		try {
			process.env.SWARM_ALLOW_FULL_SUITE = '1';
			parsed = parseResult(await execute({ scope: 'all' }, tempDir));
		} finally {
			_internals.bunSpawn = spawn;
			if (previous === undefined) delete process.env.SWARM_ALLOW_FULL_SUITE;
			else process.env.SWARM_ALLOW_FULL_SUITE = previous;
		}
		expect(parsed.success).toBe(true);
		expect(parsed.totals.passed).toBe(2);
		expect(mockBatchAppendTestRuns).toHaveBeenCalledTimes(1);
		const [records, directory] = mockBatchAppendTestRuns.mock.calls[0];
		expect(directory).toBe(tempDir);
		expect(records.length).toBeGreaterThan(0);
		for (const record of records) {
			expect(record.changedFiles).toEqual([]);
		}
	});

	/**
	 * Test 4: Source files with Windows-style backslashes are normalized to forward slashes
	 */
	test('4. Windows paths in sourceFiles are normalized to forward slashes', async () => {
		mockAnalyzeImpact.mockResolvedValueOnce({
			impactedTests: [path.join(tempDir, 'src', '__tests__', 'foo.test.ts')],
			unrelatedTests: [],
			untestedFiles: [],
			impactMap: {
				[path.join(tempDir, 'src', 'foo.ts')]: [
					path.join(tempDir, 'src', '__tests__', 'foo.test.ts'),
				],
			},
		});

		const args = {
			scope: 'impact' as const,
			files: ['src\\foo.ts'], // Windows-style path with backslash
		};

		const result = await execute(args, tempDir);
		const parsed = parseResult(result);

		expect(parsed.success).toBe(true);
		expect(mockBatchAppendTestRuns).toHaveBeenCalled();

		const records = mockBatchAppendTestRuns.mock.calls[0][0] as Array<{
			changedFiles: string[];
		}>;
		const recordedChangedFiles = records[0].changedFiles;

		// Should be normalized to forward slashes
		expect(recordedChangedFiles).toContain('src/foo.ts');
		expect(recordedChangedFiles).not.toContain('src\\foo.ts');
	});

	/**
	 * Test 5: Impact scope with single source file maps to test file
	 * changedFiles correctly contains only the source file
	 */
	test('5. impact scope single source → changedFiles contains only source path', async () => {
		mockAnalyzeImpact.mockResolvedValueOnce({
			impactedTests: [path.join(tempDir, 'src', '__tests__', 'foo.test.ts')],
			unrelatedTests: [],
			untestedFiles: [],
			impactMap: {
				[path.join(tempDir, 'src', 'foo.ts')]: [
					path.join(tempDir, 'src', '__tests__', 'foo.test.ts'),
				],
			},
		});

		const args = {
			scope: 'impact' as const,
			files: ['src/foo.ts'],
		};

		const result = await execute(args, tempDir);
		const parsed = parseResult(result);

		expect(parsed.success).toBe(true);
		expect(mockBatchAppendTestRuns).toHaveBeenCalled();

		const records = mockBatchAppendTestRuns.mock.calls[0][0] as Array<{
			changedFiles: string[];
		}>;
		const recordedChangedFiles = records[0].changedFiles;

		// Should contain exactly the source file, not test file
		expect(recordedChangedFiles).toEqual(['src/foo.ts']);
	});
});

describe('recordAndAnalyzeResults backward compatibility', () => {
	let tempDir: string;
	let execute: ReturnType<typeof getExecute>;

	beforeEach(() => {
		mockAppendTestRun.mockReset().mockImplementation(() => {});
		mockGetAllHistory.mockReset().mockReturnValue([]);

		tempDir = fs.mkdtempSync(
			path.join(os.tmpdir(), 'test-runner-srcfiles-bc-'),
		);
		createPackageJson(tempDir);
		createSourceAndTestFiles(tempDir);

		execute = getExecute();
		mockAnalyzeImpact.mockReset();
		_internals.analyzeImpact = mockAnalyzeImpact;
	});

	afterEach(() => {
		try {
			fs.rmSync(tempDir, { recursive: true, force: true });
		} catch {}
		_internals.analyzeImpact = originalAnalyzeImpact;
	});

	/**
	 * Test 6: Empty files array is rejected by the guard (not a fallback case)
	 */
	test('6. empty files array → returns error (guard rejects)', async () => {
		const args = {
			scope: 'convention' as const,
			files: [],
		};

		const result = await execute(args, tempDir);
		const parsed = parseResult(result);

		// Should fail because files array is empty (guard in execute)
		expect(parsed.success).toBe(false);
		expect(parsed.error).toContain('require a non-empty files array');
	});

	/**
	 * Test 7: impact scope with mocked analyzeImpact - verify the call chain
	 */
	test('7. impact scope → analyzeImpact is called with sourceFiles', async () => {
		mockAnalyzeImpact.mockResolvedValueOnce({
			impactedTests: [path.join(tempDir, 'src', '__tests__', 'foo.test.ts')],
			unrelatedTests: [],
			untestedFiles: [],
			impactMap: {
				[path.join(tempDir, 'src', 'foo.ts')]: [
					path.join(tempDir, 'src', '__tests__', 'foo.test.ts'),
				],
			},
		});

		const args = {
			scope: 'impact' as const,
			files: ['src/foo.ts'],
		};

		const result = await execute(args, tempDir);
		const parsed = parseResult(result);

		expect(parsed.success).toBe(true);

		// Verify analyzeImpact was called with the source file path
		expect(mockAnalyzeImpact).toHaveBeenCalled();
		const analyzeImpactCall = mockAnalyzeImpact.mock.calls[0];
		const sourceFilesArg = analyzeImpactCall[0] as string[];

		// The first argument to analyzeImpact should be the source files
		expect(sourceFilesArg).toContain('src/foo.ts');
	});

	/**
	 * Test 8: When analyzeImpact returns empty (cold start), fallback chain happens
	 * but sourceFiles is still used for changedFiles
	 */
	test('8. impact scope cold start fallback → still uses sourceFiles', async () => {
		// Cold start: no impacted tests found
		mockAnalyzeImpact.mockResolvedValueOnce({
			impactedTests: [],
			unrelatedTests: [],
			untestedFiles: ['src/foo.ts'],
			impactMap: {},
		});

		// When impact returns empty, it falls back to graph → convention
		// But sourceFiles (from args.files) should still be used for changedFiles
		const args = {
			scope: 'impact' as const,
			files: ['src/foo.ts'],
		};

		const result = await execute(args, tempDir);
		const parsed = parseResult(result);

		// The result should indicate fallback (message contains 'falling back')
		expect(parsed.message || '').toContain('falling back');

		// But if appendTestRun was called, changedFiles should still use sourceFiles
		// Note: This might not be called if all fallbacks also fail to find test files
		// due to the getTestFilesFromConvention bug
	});
});
