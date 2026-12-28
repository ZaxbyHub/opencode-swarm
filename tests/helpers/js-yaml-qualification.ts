/**
 * Shared, frozen qualification logic for the js-yaml 5 evaluation
 * (issue #4186).
 *
 * This module is the FROZEN part of the acceptance contract:
 *
 *   - `tests/integration/d12-n09-ac1.test.ts` — the bounded parser-consumer
 *     inventory, the per-consumer fixture classification and the
 *     TypeScript-independence proof.
 *   - `tests/integration/d12-n09-ac2.test.ts` — the workflow fixture corpus
 *     anchors and the malformed-control rejection mechanism.
 *
 * The specs are thin shells over this module. Because the specs carry the
 * assertions, this module also pins their BYTES
 * ({@link PUBLISHED_SPEC_DIGESTS}): a spec whose content drifts from the pin
 * fails the inventory check, so the assertion-bearing drivers cannot be
 * weakened without breaking the frozen contract.
 *
 * The module deliberately does NOT import the parser itself. It only
 * classifies the consumers, so it never becomes a consumer of its own
 * inventory.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import type { FixtureClass } from './js-yaml-input-resolver.ts';
import { classifyParserInputs } from './js-yaml-input-resolver.ts';

export const repoRoot = resolve(import.meta.dir, '../..');

/** Directories that hold repository source and may contain parser consumers. */
export const SCAN_ROOTS = ['src', 'tests', 'scripts', 'docs'] as const;

/** The bounded module-reference scan misses comments and prose-only mentions. */
export function hasParserModuleReference(text: string): boolean {
	const source = ts.createSourceFile(
		'consumer.ts',
		text,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const reassignedBindings = new Set<ts.VariableDeclaration>();
	const assignmentOperators = new Set<ts.SyntaxKind>([
		ts.SyntaxKind.EqualsToken,
		ts.SyntaxKind.PlusEqualsToken,
		ts.SyntaxKind.MinusEqualsToken,
		ts.SyntaxKind.AsteriskEqualsToken,
		ts.SyntaxKind.AsteriskAsteriskEqualsToken,
		ts.SyntaxKind.SlashEqualsToken,
		ts.SyntaxKind.PercentEqualsToken,
		ts.SyntaxKind.LessThanLessThanEqualsToken,
		ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
		ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
		ts.SyntaxKind.AmpersandEqualsToken,
		ts.SyntaxKind.BarEqualsToken,
		ts.SyntaxKind.CaretEqualsToken,
		ts.SyntaxKind.AmpersandAmpersandEqualsToken,
		ts.SyntaxKind.BarBarEqualsToken,
		ts.SyntaxKind.QuestionQuestionEqualsToken,
	]);
	const variableDeclarationAt = (
		name: string,
		location: ts.Node,
	): ts.VariableDeclaration | undefined => {
		let scope: ts.Node | undefined = location.parent;
		while (scope && !ts.isSourceFile(scope)) {
			if (ts.isBlock(scope)) {
				for (const statement of scope.statements) {
					if (!ts.isVariableStatement(statement)) continue;
					const declaration = statement.declarationList.declarations.find(
						(candidate) =>
							ts.isIdentifier(candidate.name) && candidate.name.text === name,
					);
					if (declaration) return declaration;
				}
			}
			if (
				(ts.isFunctionDeclaration(scope) ||
					ts.isFunctionExpression(scope) ||
					ts.isArrowFunction(scope) ||
					ts.isMethodDeclaration(scope) ||
					ts.isConstructorDeclaration(scope)) &&
				scope.parameters.some(
					(parameter) =>
						ts.isIdentifier(parameter.name) && parameter.name.text === name,
				)
			) {
				return undefined;
			}
			scope = scope.parent;
		}
		if (ts.isSourceFile(scope)) {
			for (const statement of scope.statements) {
				if (!ts.isVariableStatement(statement)) continue;
				const declaration = statement.declarationList.declarations.find(
					(candidate) =>
						ts.isIdentifier(candidate.name) && candidate.name.text === name,
				);
				if (declaration) return declaration;
			}
		}
		return undefined;
	};
	const assignmentNames = (expression: ts.Expression): string[] => {
		if (ts.isIdentifier(expression)) return [expression.text];
		if (ts.isArrayLiteralExpression(expression)) {
			return expression.elements.flatMap((element) =>
				ts.isOmittedExpression(element)
					? []
					: assignmentNames(
							ts.isSpreadElement(element) ? element.expression : element,
						),
			);
		}
		if (ts.isObjectLiteralExpression(expression)) {
			return expression.properties.flatMap((property) => {
				if (ts.isPropertyAssignment(property)) {
					return assignmentNames(property.initializer);
				}
				if (ts.isShorthandPropertyAssignment(property)) {
					return [property.name.text];
				}
				if (ts.isSpreadAssignment(property)) {
					return assignmentNames(property.expression);
				}
				return [];
			});
		}
		return [];
	};
	const indexReassignments = (node: ts.Node): void => {
		if (
			ts.isBinaryExpression(node) &&
			assignmentOperators.has(node.operatorToken.kind)
		) {
			for (const name of assignmentNames(node.left)) {
				const declaration = variableDeclarationAt(name, node);
				if (declaration) reassignedBindings.add(declaration);
			}
		}
		if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
			if (
				node.operator === ts.SyntaxKind.PlusPlusToken ||
				node.operator === ts.SyntaxKind.MinusMinusToken
			) {
				for (const name of assignmentNames(node.operand)) {
					const declaration = variableDeclarationAt(name, node);
					if (declaration) reassignedBindings.add(declaration);
				}
			}
		}
		ts.forEachChild(node, indexReassignments);
	};
	indexReassignments(source);
	const isStableBinding = (declaration: ts.VariableDeclaration): boolean =>
		(declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
		!reassignedBindings.has(declaration);
	const moduleNameOf = (
		expression: ts.Expression | undefined,
		seen = new Set<string>(),
	): string | null => {
		if (!expression) return null;
		if (
			ts.isStringLiteral(expression) ||
			ts.isNoSubstitutionTemplateLiteral(expression)
		) {
			return expression.text;
		}
		if (!ts.isIdentifier(expression) || seen.has(expression.text)) return null;
		seen.add(expression.text);
		let scope: ts.Node | undefined = expression.parent;
		while (scope && !ts.isSourceFile(scope)) {
			if (ts.isBlock(scope)) {
				for (const statement of scope.statements) {
					if (!ts.isVariableStatement(statement)) continue;
					for (const declaration of statement.declarationList.declarations) {
						if (
							ts.isIdentifier(declaration.name) &&
							declaration.name.text === expression.text
						) {
							return declaration.initializer && isStableBinding(declaration)
								? moduleNameOf(declaration.initializer, seen)
								: null;
						}
					}
				}
			}
			if (
				(ts.isFunctionDeclaration(scope) ||
					ts.isFunctionExpression(scope) ||
					ts.isArrowFunction(scope) ||
					ts.isMethodDeclaration(scope) ||
					ts.isConstructorDeclaration(scope)) &&
				scope.parameters.some(
					(parameter) =>
						ts.isIdentifier(parameter.name) &&
						parameter.name.text === expression.text,
				)
			) {
				return null;
			}
			scope = scope.parent;
		}
		if (ts.isSourceFile(scope)) {
			for (const statement of scope.statements) {
				if (!ts.isVariableStatement(statement)) continue;
				for (const declaration of statement.declarationList.declarations) {
					if (
						ts.isIdentifier(declaration.name) &&
						declaration.name.text === expression.text
					) {
						return declaration.initializer && isStableBinding(declaration)
							? moduleNameOf(declaration.initializer, seen)
							: null;
					}
				}
			}
		}
		return null;
	};
	const potentiallyParserModule = (
		expression: ts.Expression,
		seen = new Set<string>(),
	): boolean => {
		const moduleName = moduleNameOf(expression);
		if (moduleName !== null) return moduleName.startsWith('js-yaml');
		if (!ts.isIdentifier(expression) || seen.has(expression.text)) return false;
		seen.add(expression.text);

		let parameterIndex = -1;
		let owner: ts.FunctionLikeDeclaration | undefined;
		let declaration: ts.VariableDeclaration | undefined;
		let scope: ts.Node | undefined = expression.parent;
		while (scope && !ts.isSourceFile(scope)) {
			if (
				ts.isFunctionDeclaration(scope) ||
				ts.isFunctionExpression(scope) ||
				ts.isArrowFunction(scope) ||
				ts.isMethodDeclaration(scope) ||
				ts.isConstructorDeclaration(scope)
			) {
				parameterIndex = scope.parameters.findIndex(
					(parameter) =>
						ts.isIdentifier(parameter.name) &&
						parameter.name.text === expression.text,
				);
				if (parameterIndex >= 0) owner = scope;
			}
			if (ts.isBlock(scope)) {
				for (const statement of scope.statements) {
					if (!ts.isVariableStatement(statement)) continue;
					declaration = statement.declarationList.declarations.find(
						(candidate) =>
							ts.isIdentifier(candidate.name) &&
							candidate.name.text === expression.text,
					);
					if (declaration) break;
				}
			}
			if (parameterIndex >= 0 || declaration) break;
			scope = scope.parent;
		}
		if (!declaration) {
			for (const statement of source.statements) {
				if (!ts.isVariableStatement(statement)) continue;
				declaration = statement.declarationList.declarations.find(
					(candidate) =>
						ts.isIdentifier(candidate.name) &&
						candidate.name.text === expression.text,
				);
				if (declaration) break;
			}
		}

		if (
			declaration?.initializer &&
			ts.isIdentifier(declaration.initializer) &&
			declaration.initializer.text === expression.text
		) {
			return true;
		}

		if (parameterIndex >= 0 && owner) {
			const functionName = ts.isFunctionDeclaration(owner)
				? owner.name?.text
				: ts.isMethodDeclaration(owner)
					? owner.name.getText(source)
					: ts.isFunctionExpression(owner) || ts.isArrowFunction(owner)
						? owner.name && ts.isIdentifier(owner.name)
							? owner.name.text
							: ts.isVariableDeclaration(owner.parent) &&
									ts.isIdentifier(owner.parent.name)
								? owner.parent.name.text
								: undefined
						: undefined;
			const parameters = owner.parameters;
			if (functionName) {
				const callSiteNames: Array<string | null> = [];
				const findCalls = (node: ts.Node): void => {
					if (
						ts.isCallExpression(node) &&
						((ts.isIdentifier(node.expression) &&
							node.expression.text === functionName) ||
							(ts.isPropertyAccessExpression(node.expression) &&
								node.expression.name.text === functionName))
					) {
						callSiteNames.push(moduleNameOf(node.arguments[parameterIndex]));
					}
					ts.forEachChild(node, findCalls);
				};
				findCalls(source);
				if (callSiteNames.some((name) => name?.startsWith('js-yaml'))) {
					return true;
				}
				if (
					callSiteNames.length > 0 &&
					callSiteNames.every((name) => name !== null)
				) {
					return false;
				}
			}
			if (parameterIndex === 0 && parameters.length === 1) {
				return true;
			}
		}

		if (declaration?.initializer) {
			if (potentiallyParserModule(declaration.initializer, seen)) return true;
			let hasNonModuleConstructor = false;
			const inspectInitializer = (node: ts.Node): void => {
				if (
					ts.isCallExpression(node) &&
					((ts.isIdentifier(node.expression) &&
						['pathToFileURL', 'join', 'resolve'].includes(
							node.expression.text,
						)) ||
						(ts.isPropertyAccessExpression(node.expression) &&
							['join', 'resolve'].includes(node.expression.name.text)))
				) {
					hasNonModuleConstructor = true;
				}
				ts.forEachChild(node, inspectInitializer);
			};
			inspectInitializer(declaration.initializer);
			if (hasNonModuleConstructor) return false;
		}
		return true;
	};
	let found = false;
	const visit = (node: ts.Node): void => {
		if (found) return;
		if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
			if (
				node.moduleSpecifier &&
				typeof node.moduleSpecifier === 'object' &&
				typeof moduleSpecifierText(node.moduleSpecifier) === 'string' &&
				moduleSpecifierText(node.moduleSpecifier)?.startsWith('js-yaml')
			) {
				found = true;
				return;
			}
		}
		if (ts.isCallExpression(node)) {
			const expression = node.expression;
			const createRequireAliases = new Set<string>();
			for (const statement of source.statements) {
				if (!ts.isVariableStatement(statement)) continue;
				for (const declaration of statement.declarationList.declarations) {
					if (
						ts.isIdentifier(declaration.name) &&
						declaration.initializer &&
						ts.isCallExpression(declaration.initializer) &&
						ts.isIdentifier(declaration.initializer.expression) &&
						declaration.initializer.expression.text === 'createRequire'
					) {
						createRequireAliases.add(declaration.name.text);
					}
				}
			}
			const directRequire =
				ts.isIdentifier(expression) && expression.text === 'require';
			const dynamicImport = expression.kind === ts.SyntaxKind.ImportKeyword;
			const createRequire =
				(ts.isCallExpression(expression) &&
					ts.isIdentifier(expression.expression) &&
					expression.expression.text === 'createRequire') ||
				(ts.isIdentifier(expression) &&
					createRequireAliases.has(expression.text));
			if (directRequire || dynamicImport || createRequire) {
				const argument = node.arguments[0];
				if (argument && potentiallyParserModule(argument)) {
					found = true;
					return;
				}
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

/** Bounded parallelism for the repository-wide consumer scan. */
export const SCAN_CONCURRENCY = 64;

/**
 * Fixture classes.
 *
 * F1 — the parser is handed a workflow definition file.
 * F2 — the parser is handed inline YAML content.
 * F3 — the parser input passes through an existence guard, so the file may be
 *      absent and the consumer must tolerate that.
 * F4 — the parser input enumerates the whole workflow corpus.
 * F5 — opaque input the bounded resolver cannot follow; AC1 rejects this class.
 */
export type { FixtureClass } from './js-yaml-input-resolver.ts';

export interface ConsumerClassification {
	/** Repository-relative path of the consumer. */
	path: string;
	/** The local alias the consumer binds the named `load` export to. */
	alias: string;
	/** Workflow basenames handed to the parser by literal path. */
	fixtures: string[];
	/** Fixture classes the consumer exercises. */
	classes: FixtureClass[];
}

/**
 * The qualification BASELINE for the TypeScript compiler.
 *
 * These are the values recorded at the qualification base commit. The
 * acceptance check requires the current tree to still carry them, which is
 * what "the parser candidate leaves the TypeScript dependency unchanged"
 * means operationally. Moving the baseline is a deliberate, reviewed act.
 */
export const TYPESCRIPT_BASELINE = {
	declared: '^5.7.3',
	locked: '5.9.3',
} as const;

/**
 * The published acceptance specs, pinned by content digest.
 *
 * The specs carry the assertions, so the frozen module binds their bytes.
 * The digests are computed over the exact file bytes and are verified by the
 * AC1 spec itself.
 */
export const PUBLISHED_SPEC_DIGESTS: Record<string, string> = {
	'tests/integration/d12-n09-ac1.test.ts':
		'ce7a9b45c56271c69a129fa163a08047ebc55c04bce644d45915642f6eac8991',
	'tests/integration/d12-n09-ac2.test.ts':
		'a12d0658f84c91d443b8593dee9dbec487100d1f34b20a37c2798544894ffd9c',
	'tests/helpers/js-yaml-ac1-closure.test.ts':
		'018dbad20980b64be377d18021eaa8dec48c35ef0feae99bb1cf9bffcb7a8ea0',
	'tests/helpers/js-yaml-ac1-consumer-regressions.ts':
		'dba7d89c0a1e31ef0855b0b7ffe4c62b8561d4bc7729a72df0fa31b9c4b739a5',
};

/** Every parser reference form a consumer can use. */
export const PARSER_REFERENCE_FORMS = [
	{
		id: 'esm-default',
		pattern:
			/^\s*import\s+[A-Za-z_$][\w$]*\s*(?:,\s*(?:\{[^}]*\}|\*\s+as\s+[A-Za-z_$][\w$]*))?\s+from\s*(['"`])js-yaml\1/m,
	},
	{
		id: 'esm-named',
		pattern:
			/^\s*import\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\}\s*from\s*(['"`])js-yaml\1/m,
	},
	{
		id: 'esm-namespace',
		pattern:
			/^\s*import\s*\*\s+as\s+[A-Za-z_$][\w$]*\s+from\s*(['"`])js-yaml\1/m,
	},
	{ id: 'cjs-require', pattern: /require\(\s*['"`]js-yaml['"`]\s*\)/ },
	{ id: 'dynamic-import', pattern: /import\(\s*['"`]js-yaml['"`]\s*\)/ },
	{
		id: 'create-require',
		pattern: /createRequire\([\s\S]{0,200}?['"`]js-yaml['"`]/,
	},
	{ id: 'subpath-import', pattern: /['"`]js-yaml\/[^'"`]+['"`]/ },
	{
		id: 'unsupported-template-reference',
		pattern: /(?:require|import)\s*\(\s*`[^`]*js-yaml[^`]*`\s*\)/,
	},
] as const;

/** The workflow corpus directory, relative to the repository root. */
const WORKFLOWS_DIR = ['.github', 'workflows'] as const;

/**
 * The bounded parser-consumer surface, with each consumer's fixture class.
 *
 * This table is the frozen inventory. A new consumer must be added here with
 * its classification before the qualification covers it; a consumer that
 * disappears must be removed here. The AC1 spec asserts that the derived
 * classification of every entry still matches this table, so the table cannot
 * drift away from the code.
 */

/**
 * The bounded parser-consumer surface, with each consumer's fixture class.
 *
 * This table is the frozen inventory. A new consumer must be added here with
 * its classification before the qualification covers it; a consumer that
 * disappears must be removed here. The AC1 spec asserts that the derived
 * classification of every entry still matches this table, so the table cannot
 * drift away from the code.
 */
export const EXPECTED_CONSUMERS: ReadonlyArray<ConsumerClassification> = [
	{
		path: 'tests/helpers/workflow-step.ts',
		alias: 'load',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/integration/d12-n09-ac2.test.ts',
		alias: 'load',
		fixtures: [],
		classes: ['F2', 'F4'],
	},
	{
		path: 'tests/security/ci-workflow-security.test.ts',
		alias: 'load',
		fixtures: ['windows-container-ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/security/workflow-security-tester.ts',
		alias: 'load',
		fixtures: [],
		classes: ['F6'],
	},
	{
		path: 'tests/unit/ci/windows-container-receipts.test.ts',
		alias: 'load',
		fixtures: ['ci.yml', 'windows-container-ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/ci/pr-standards-placeholders.test.ts',
		alias: 'parse',
		fixtures: ['pr-standards.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/check-workflow-timeouts-issue-3259.test.ts',
		alias: 'parse',
		fixtures: ['ci.yml', 'release-and-publish.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/autofs-mac-pool-env.test.ts',
		alias: 'load',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-coverage-hosted-switch.test.ts',
		alias: 'load',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-merge-group-fast-paths-wiring.test.ts',
		alias: 'load',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-merge-group-fast-paths.test.ts',
		alias: 'load',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-self-hosted-keep-node-modules.test.ts',
		alias: 'load',
		fixtures: ['ci.yml', 'host-contract-check.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-self-hosted-routing.test.ts',
		alias: 'load',
		fixtures: [],
		classes: ['F4'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-unit-job-ceiling.test.ts',
		alias: 'parse',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-unit-matrix-router.test.ts',
		alias: 'load',
		fixtures: [],
		classes: ['F4'],
	},
	{
		path: 'tests/unit/scripts/ci/ci-unit-router.test.ts',
		alias: 'load',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/flake-incident-report-failures.test.ts',
		alias: 'load',
		fixtures: ['flake-detection.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/host-contract-check-workflow-2902.test.ts',
		alias: 'load',
		fixtures: ['host-contract-check.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/merge-group-stale-runner-classifier-pins.test.ts',
		alias: 'load',
		fixtures: ['ci.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/quarantine-aging-workflow-2905.test.ts',
		alias: 'load',
		fixtures: ['quarantine-aging.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/ci/release-fragments-gh-auth-shape-2898.test.ts',
		alias: 'parse',
		fixtures: [],
		classes: ['F4'],
	},
	{
		path: 'tests/unit/scripts/dependency-bump-workflow-contract.test.ts',
		alias: 'parse',
		fixtures: ['dependency-bump.yml'],
		classes: ['F1', 'F3'],
	},
	{
		path: 'tests/unit/scripts/fragment-gate-cleanup-transport-3299.test.ts',
		alias: 'parse',
		fixtures: ['release-and-publish.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/fragment-gate-workflow-contract.test.ts',
		alias: 'parse',
		fixtures: ['pr-standards.yml', 'release-and-publish.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/pr-standards-dispatch-guard-3307.test.ts',
		alias: 'parse',
		fixtures: ['pr-standards.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/release-cleanup-checkout-contract.test.ts',
		alias: 'parse',
		fixtures: ['release-and-publish.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/release-fragment-cleanup-workflow.test.ts',
		alias: 'parse',
		fixtures: ['pr-standards.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/release-health-summary-alarm.test.ts',
		alias: 'parse',
		fixtures: ['release-and-publish.yml'],
		classes: ['F1'],
	},
	{
		path: 'tests/unit/scripts/workflow-hardening.test.ts',
		alias: 'parse',
		fixtures: ['pr-standards.yml'],
		classes: ['F1'],
	},
];

function walk(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(full, out);
			continue;
		}
		if (!/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) continue;
		out.push(full);
	}
	return out;
}

/** Every repository file whose text mentions the parser. */
export async function scanParserMentions(root = repoRoot): Promise<string[]> {
	const files: string[] = [];
	for (const scanRoot of SCAN_ROOTS) {
		const dir = join(root, scanRoot);
		if (!existsSync(dir)) continue;
		walk(dir, files);
	}
	const hits: string[] = [];
	let cursor = 0;
	const worker = async (): Promise<void> => {
		while (cursor < files.length) {
			const file = files[cursor];
			cursor += 1;
			const text = await readFile(file, 'utf8');
			if (hasParserModuleReference(text)) {
				hits.push(relative(root, file).split(sep).join('/'));
			}
		}
	};
	const workers = Math.min(SCAN_CONCURRENCY, files.length);
	await Promise.all(Array.from({ length: workers }, () => worker()));
	return hits.sort();
}

/** True when the source references the parser as a module. */
export function isParserConsumer(text: string): boolean {
	return hasParserModuleReference(text);
}

/**
 * The local alias a consumer binds the parser to, together with the import
 * form. A named import of `load` is the only form js-yaml 5 supports.
 */
function moduleSpecifierText(node: ts.Expression): string | null {
	if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
		return node.text;
	}
	return null;
}

export function parserBindings(text: string): Array<{
	form: 'esm-named' | 'esm-default' | 'esm-namespace' | 'other';
	alias: string | null;
}> {
	const source = ts.createSourceFile(
		'consumer.ts',
		text,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS,
	);
	const bindings: Array<{
		form: 'esm-named' | 'esm-default' | 'esm-namespace' | 'other';
		alias: string | null;
	}> = [];
	for (const statement of source.statements) {
		if (ts.isExportDeclaration(statement)) {
			const moduleName = statement.moduleSpecifier
				? moduleSpecifierText(statement.moduleSpecifier)
				: null;
			if (moduleName?.startsWith('js-yaml')) {
				bindings.push({ form: 'other', alias: null });
			}
			continue;
		}
		if (!ts.isImportDeclaration(statement)) continue;
		const moduleName = moduleSpecifierText(statement.moduleSpecifier);
		if (moduleName === null) {
			bindings.push({ form: 'other', alias: null });
			continue;
		}
		if (!moduleName.startsWith('js-yaml')) continue;
		if (moduleName !== 'js-yaml') {
			bindings.push({ form: 'other', alias: null });
			continue;
		}
		const clause = statement.importClause;
		if (clause?.name) {
			bindings.push({ form: 'esm-default', alias: clause.name.text });
		} else if (
			clause?.namedBindings &&
			ts.isNamespaceImport(clause.namedBindings)
		) {
			bindings.push({
				form: 'esm-namespace',
				alias: clause.namedBindings.name.text,
			});
		} else if (
			clause?.namedBindings &&
			ts.isNamedImports(clause.namedBindings) &&
			clause.namedBindings.elements.length === 1 &&
			(
				clause.namedBindings.elements[0].propertyName ??
				clause.namedBindings.elements[0].name
			).text === 'load'
		) {
			bindings.push({
				form: 'esm-named',
				alias: clause.namedBindings.elements[0].name.text,
			});
		} else {
			bindings.push({ form: 'other', alias: null });
		}
	}
	const createRequireAliases = new Set<string>();
	const collectCreateRequireAliases = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			ts.isCallExpression(node.initializer) &&
			ts.isIdentifier(node.initializer.expression) &&
			node.initializer.expression.text === 'createRequire'
		) {
			createRequireAliases.add(node.name.text);
		}
		ts.forEachChild(node, collectCreateRequireAliases);
	};
	collectCreateRequireAliases(source);
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && node.arguments[0]) {
			const moduleName = moduleSpecifierText(node.arguments[0]);
			const isRequireCall =
				ts.isIdentifier(node.expression) && node.expression.text === 'require';
			const isDynamicImport =
				node.expression.kind === ts.SyntaxKind.ImportKeyword;
			const isCreateRequireCall =
				(ts.isCallExpression(node.expression) &&
					ts.isIdentifier(node.expression.expression) &&
					node.expression.expression.text === 'createRequire') ||
				(ts.isIdentifier(node.expression) &&
					createRequireAliases.has(node.expression.text));
			const isParserCall =
				isRequireCall || isDynamicImport || isCreateRequireCall;
			if (
				isParserCall &&
				(moduleName?.startsWith('js-yaml') ??
					(node.arguments[0].getText(source).includes('js-yaml') ||
						(!ts.isStringLiteral(node.arguments[0]) &&
							!ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))))
			) {
				bindings.push({ form: 'other', alias: null });
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return bindings;
}

/** The first parser binding, retained for existing callers. */
export function parserBinding(text: string): {
	form: 'esm-named' | 'esm-default' | 'esm-namespace' | 'other';
	alias: string | null;
} {
	const bindings = parserBindings(text);
	return (
		bindings.find((binding) => binding.form !== 'esm-named') ??
		bindings[0] ?? { form: 'other', alias: null }
	);
}

/**
 * Derive a consumer's fixture classification from the arguments it actually
 * hands to the parser.
 *
 * The AST resolver follows local constants, helpers, loops and constructor
 * properties, so incidental matching text elsewhere in the file cannot keep a
 * stale classification green.
 */
export function classifyConsumer(
	relPath: string,
): Omit<ConsumerClassification, 'alias'> {
	return { path: relPath, ...classifyParserInputs(repoRoot, relPath) };
}

/** Every workflow definition file in the repository corpus. */
export function workflowCorpus(): string[] {
	const dir = join(repoRoot, ...WORKFLOWS_DIR);
	return readdirSync(dir)
		.filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
		.sort();
}

/**
 * Required parsed anchors per workflow file.
 *
 * These are the structural properties every consumer relies on: a workflow
 * document with an `on` trigger mapping and a non-empty `jobs` mapping whose
 * entries are real job definitions.
 */
export const WORKFLOW_ANCHORS: Record<string, string[]> = {
	'check-duplicates.yml': ['check-duplicates'],
	'ci.yml': [
		'quality',
		'unit',
		'coverage',
		'integration',
		'package-check',
		'security',
	],
	'dependency-bump.yml': ['dependency-bump'],
	'drift-check.yml': ['drift', 'post-drift-report'],
	'flake-detection.yml': ['detect'],
	'host-contract-check.yml': ['check'],
	'pr-standards.yml': ['check-title', 'pr-standards'],
	'quarantine-aging.yml': ['aging'],
	'release-and-publish.yml': [
		'release-please',
		'publish-npm',
		'cleanup-release-fragments',
	],
	'stale.yml': ['stale'],
	'swarm-implement.yml': ['implement'],
	'windows-container-ci.yml': ['windows-container'],
};

/**
 * The workflow-shape check the consumers rely on.
 *
 * It is the mechanism that rejects a syntactically valid document that is not
 * a workflow: the parser accepts it, and this check throws.
 */
export class WorkflowShapeError extends Error {}

/** Throws {@link WorkflowShapeError} when the document is not a workflow. */
export function assertWorkflowShape(document: unknown): void {
	const doc = document as { on?: unknown; jobs?: unknown } | null;
	if (!doc || typeof doc !== 'object') {
		throw new WorkflowShapeError('workflow document is not a mapping');
	}
	if (!Object.hasOwn(doc, 'on')) {
		throw new WorkflowShapeError(
			'workflow document has no `on` trigger mapping',
		);
	}
	const jobs = doc.jobs;
	if (!jobs || typeof jobs !== 'object' || Object.keys(jobs).length === 0) {
		throw new WorkflowShapeError('workflow document has no `jobs` mapping');
	}
}

/**
 * Malformed YAML syntax controls.
 *
 * These are SYNTAX failures: the parser must reject them. A syntactically
 * valid YAML document with an invalid GitHub workflow SHAPE is a different
 * class — see {@link VALID_YAML_INVALID_WORKFLOW}.
 */
export const MALFORMED_YAML_CONTROLS: ReadonlyArray<{
	name: string;
	source: string;
}> = [
	{ name: 'unclosed flow sequence', source: 'key: [unclosed\n' },
	{ name: 'unclosed flow mapping', source: '{ a: 1\n' },
	{ name: 'tab indentation', source: 'a:\n\tb: 1\n' },
	{ name: 'unterminated double quote', source: 'foo: "unterminated\n' },
	{ name: 'invalid anchor reference', source: 'a: *missing_anchor\n' },
	{ name: 'duplicate mapping key', source: 'a: 1\na: 2\n' },
];

/**
 * Valid YAML that is NOT a valid GitHub workflow.
 *
 * The parser is a YAML parser, not a workflow-schema validator: this document
 * parses successfully, and {@link assertWorkflowShape} is what rejects it.
 */
export const VALID_YAML_INVALID_WORKFLOW = {
	name: 'workflow shape without a jobs mapping',
	source: 'on:\n  push:\n    branches: [main]\n',
};

/** TypeScript independence evidence, read from the repository manifest. */
export interface TypescriptIndependence {
	/** The declared devDependency range. */
	declared: string | undefined;
	/** The resolved version recorded in the lockfile. */
	locked: string | undefined;
	/** The complete runtime dependency closure of the installed parser. */
	parserDependencyClosure: string[];
	/** True when the parser's own manifest was readable. */
	parserManifestPresent: boolean;
	/**
	 * Runtime dependencies whose installed manifest could not be resolved from
	 * their parent's install location or the hoisted root. FAIL-CLOSED: any
	 * entry here means the closure was NOT fully traversed, and AC1 rejects
	 * the result instead of trusting a partial closure.
	 */
	unresolvedDependencies: string[];
}

/**
 * Read the compiler declaration, the locked resolution and the parser's FULL
 * runtime dependency closure.
 *
 * The closure is transitive and FAIL-CLOSED: when the installed parser
 * manifest cannot be read, `parserManifestPresent` is false and the caller
 * must fail rather than accept an empty dependency list.
 */
export function readTypescriptIndependence(): TypescriptIndependence {
	const manifest = JSON.parse(
		readFileSync(join(repoRoot, 'package.json'), 'utf8'),
	) as {
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	const lock = readFileSync(join(repoRoot, 'bun.lock'), 'utf8');
	const locked = /"typescript"\s*:\s*\["typescript@([^"\]]+)"/.exec(lock)?.[1];
	const closure = new Set<string>();
	const visitedInstallations = new Set<string>();
	let parserManifestPresent = false;
	const unresolvedDependencies: string[] = [];
	const parserManifest = join(
		repoRoot,
		'node_modules',
		'js-yaml',
		'package.json',
	);
	if (existsSync(parserManifest)) {
		parserManifestPresent = true;
		const queue = Object.keys(
			(
				JSON.parse(readFileSync(parserManifest, 'utf8')) as {
					dependencies?: Record<string, string>;
				}
			).dependencies ?? {},
		).map((name) => ({
			name,
			/** The directory containing the parent's installed package. */
			from: join(repoRoot, 'node_modules', 'js-yaml'),
		}));
		while (queue.length > 0) {
			const { name, from } = queue.shift() as {
				name: string;
				from: string;
			};
			// Resolve each requested dependency from its parent's nested install
			// location first, then the hoisted root. The same package name can
			// identify distinct installations with different runtime closures.
			const dependencyDir = [
				join(from, 'node_modules', name),
				join(repoRoot, 'node_modules', name),
			].find((dir) => existsSync(join(dir, 'package.json')));
			if (!dependencyDir) {
				unresolvedDependencies.push(name);
				continue;
			}
			const dependencyManifest = join(dependencyDir, 'package.json');
			closure.add(name);
			const installationId = resolve(dependencyDir);
			if (visitedInstallations.has(installationId)) continue;
			visitedInstallations.add(installationId);
			const meta = JSON.parse(readFileSync(dependencyManifest, 'utf8')) as {
				dependencies?: Record<string, string>;
			};
			for (const dependency of Object.keys(meta.dependencies ?? {})) {
				queue.push({
					name: dependency,
					from: dependencyDir,
				});
			}
		}
	}
	return {
		declared: manifest.devDependencies?.['typescript'],
		locked,
		parserDependencyClosure: [...closure].sort(),
		parserManifestPresent,
		unresolvedDependencies: [...unresolvedDependencies].sort(),
	};
}

/** The sha256 digest of a repository file's exact bytes. */
export function fileDigest(relPath: string): string {
	const bytes = readFileSync(join(repoRoot, relPath));
	return createHash('sha256').update(bytes).digest('hex');
}

/** The digest of every published spec, compared against the frozen pins. */
export function publishedSpecDigestReport(): Array<{
	path: string;
	expected: string;
	actual: string;
	matches: boolean;
}> {
	return Object.entries(PUBLISHED_SPEC_DIGESTS).map(([path, expected]) => {
		const actual = fileDigest(path);
		return { path, expected, actual, matches: actual === expected };
	});
}
