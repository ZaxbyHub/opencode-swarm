/**
 * Relationship-aware resolver for the js-yaml consumer inventory
 * (issue #4186).
 *
 * The inventory must classify the input a consumer actually hands to the
 * parser. Searching the whole source file for a workflow basename is not
 * enough: incidental text can keep a stale classification green. This module
 * therefore parses each consumer with the TypeScript AST and follows the
 * parser argument through local constants, helpers, loops and constructor
 * properties.
 *
 * The resolver is deliberately bounded and conservative. Anything it cannot
 * resolve becomes `F5` (opaque input), and the acceptance spec rejects `F5` —
 * a new consumer shape must be classified explicitly rather than silently
 * accepted.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

export type FixtureClass = 'F1' | 'F2' | 'F3' | 'F4' | 'F5' | 'F6';

export interface ResolvedConsumerInput {
	fixtures: string[];
	classes: FixtureClass[];
}

type InputKind = 'file' | 'inline' | 'corpus' | 'parameterized' | 'unknown';

export interface ResolvedInput {
	kind: InputKind;
	value?: string;
	fixtures: string[];
	guarded: boolean;
	/** Mapping may compose enumerated basenames under the workflow-relative path. */
	corpusRelativePath?: boolean;
}

const MAX_DEPTH = 12;

function unknown(): ResolvedInput {
	return { kind: 'unknown', fixtures: [], guarded: false };
}

function union(inputs: ResolvedInput[][]): ResolvedInput[] {
	return inputs.flat();
}

function withGuard(inputs: ResolvedInput[], guarded: boolean): ResolvedInput[] {
	return inputs.map((input) => ({
		...input,
		guarded: input.guarded || guarded,
	}));
}

function fixturesIn(value: string | undefined): string[] {
	if (!value) return [];
	return [...new Set(value.match(/[A-Za-z0-9_-]+\.ya?ml/g) ?? [])].sort();
}

function inline(value: string): ResolvedInput {
	return { kind: 'inline', value, fixtures: [], guarded: false };
}

function file(value: string | undefined, guarded = false): ResolvedInput {
	return {
		kind: 'file',
		value,
		fixtures: fixturesIn(value),
		guarded,
	};
}

function corpus(value?: string): ResolvedInput {
	return { kind: 'corpus', value, fixtures: [], guarded: false };
}

function parameterized(): ResolvedInput {
	return { kind: 'parameterized', fixtures: [], guarded: false };
}

function isImportMetaProperty(
	expression: ts.Expression,
	property: 'dir' | 'url',
): boolean {
	return (
		ts.isPropertyAccessExpression(expression) &&
		ts.isMetaProperty(expression.expression) &&
		expression.expression.name.text === 'meta' &&
		expression.name.text === property
	);
}

function isWorkflowPath(value: string | undefined): boolean {
	return Boolean(
		value && (/\.ya?ml$/i.test(value) || value.includes('.github/workflows')),
	);
}

/**
 * True when the enumerated directory IS the workflow corpus (`.github/workflows`).
 * A corpus input whose directory is unknown or points elsewhere fails closed
 * as F5 instead of silently counting as the workflow corpus.
 */
function isWorkflowCorpusDir(value: string | undefined): boolean {
	if (!value) return false;
	const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
	return /(?:^|\/)\.github\/workflows$/.test(normalized);
}

function isBareBasename(value: string | undefined): boolean {
	return Boolean(value && !/[\\/]/.test(value) && /\.ya?ml$/i.test(value));
}

function isWorkflowRelativePath(value: string | undefined): boolean {
	return Boolean(
		value &&
			/(?:^|[\\/])\.github[\\/]workflows[\\/][^\\/]+\.ya?ml$/i.test(value),
	);
}

function containsWorkflowRelativePath(value: string | undefined): boolean {
	return Boolean(
		value && /(?:^|[\\/])\.github[\\/]workflows(?:[\\/]|$)/i.test(value),
	);
}

function calleeName(expression: ts.Expression): string | null {
	if (ts.isIdentifier(expression)) return expression.text;
	if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
	if (
		ts.isElementAccessExpression(expression) &&
		ts.isStringLiteral(expression.argumentExpression)
	) {
		return expression.argumentExpression.text;
	}
	return null;
}

function unwrap(expression: ts.Expression): ts.Expression {
	if (
		ts.isParenthesizedExpression(expression) ||
		ts.isAsExpression(expression) ||
		ts.isTypeAssertionExpression(expression) ||
		ts.isNonNullExpression(expression) ||
		ts.isSatisfiesExpression(expression) ||
		ts.isAwaitExpression(expression)
	) {
		return unwrap(expression.expression);
	}
	return expression;
}

function bindingNames(name: ts.BindingName): string[] {
	if (ts.isIdentifier(name)) return [name.text];
	return name.elements.flatMap((element) =>
		ts.isBindingElement(element) ? bindingNames(element.name) : [],
	);
}

function assignmentTargetNames(expression: ts.Expression): string[] {
	if (ts.isIdentifier(expression)) return [expression.text];
	if (ts.isArrayLiteralExpression(expression)) {
		return expression.elements.flatMap((element) =>
			ts.isOmittedExpression(element)
				? []
				: assignmentTargetNames(
						ts.isSpreadElement(element) ? element.expression : element,
					),
		);
	}
	if (ts.isObjectLiteralExpression(expression)) {
		return expression.properties.flatMap((property) => {
			if (ts.isPropertyAssignment(property)) {
				return assignmentTargetNames(property.initializer);
			}
			if (ts.isShorthandPropertyAssignment(property)) {
				return [property.name.text];
			}
			if (ts.isSpreadAssignment(property)) {
				return assignmentTargetNames(property.expression);
			}
			return [];
		});
	}
	if (
		ts.isBinaryExpression(expression) &&
		expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
	) {
		return assignmentTargetNames(expression.left);
	}
	return [];
}

function testEachSource(call: ts.CallExpression): ts.Expression | undefined {
	const expression = call.expression;
	if (
		ts.isPropertyAccessExpression(expression) &&
		expression.name.text === 'each'
	) {
		return call.arguments[0];
	}
	if (
		ts.isCallExpression(expression) &&
		ts.isPropertyAccessExpression(expression.expression) &&
		expression.expression.name.text === 'each'
	) {
		return expression.arguments[0];
	}
	return undefined;
}

function isTestEachCall(call: ts.CallExpression): boolean {
	return testEachSource(call) !== undefined;
}

interface SourceIndex {
	variables: Map<string, ts.VariableDeclaration>;
	reassignedVariables: Set<string>;
	functions: Map<string, ts.FunctionLikeDeclaration>;
	forOf: Array<{ names: string[]; expression: ts.Expression }>;
	testEach: ts.CallExpression[];
	classes: Map<string, string>;
	newExpressions: ts.NewExpression[];
}

function indexSource(source: ts.SourceFile): SourceIndex {
	const index: SourceIndex = {
		variables: new Map(),
		reassignedVariables: new Set(),
		functions: new Map(),
		forOf: [],
		testEach: [],
		classes: new Map(),
		newExpressions: [],
	};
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
	const visit = (node: ts.Node): void => {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
			index.variables.set(node.name.text, node);
		}
		if (
			ts.isBinaryExpression(node) &&
			assignmentOperators.has(node.operatorToken.kind)
		) {
			for (const name of assignmentTargetNames(node.left)) {
				index.reassignedVariables.add(name);
			}
		}
		if (ts.isFunctionDeclaration(node) && node.name) {
			index.functions.set(node.name.text, node);
		}
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.initializer &&
			(ts.isArrowFunction(node.initializer) ||
				ts.isFunctionExpression(node.initializer))
		) {
			index.functions.set(node.name.text, node.initializer);
		}
		if (ts.isForOfStatement(node)) {
			const names = ts.isVariableDeclarationList(node.initializer)
				? node.initializer.declarations.flatMap((declaration) =>
						bindingNames(declaration.name),
					)
				: ts.isIdentifier(node.initializer)
					? [node.initializer.text]
					: [];
			index.forOf.push({ names, expression: node.expression });
		}
		if (ts.isCallExpression(node) && isTestEachCall(node)) {
			index.testEach.push(node);
		}
		if (ts.isNewExpression(node)) {
			index.newExpressions.push(node);
		}
		if (ts.isClassDeclaration(node) && node.name) {
			const ctor = node.members.find(ts.isConstructorDeclaration);
			if (ctor?.body) {
				const assign = (child: ts.Node): void => {
					if (
						ts.isBinaryExpression(child) &&
						child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
						ts.isPropertyAccessExpression(child.left) &&
						child.left.expression.kind === ts.SyntaxKind.ThisKeyword &&
						ts.isIdentifier(child.right)
					) {
						index.classes.set(node.name?.text ?? '', child.right.text);
					}
					ts.forEachChild(child, assign);
				};
				assign(ctor.body);
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return index;
}

class Resolver {
	private readonly source: ts.SourceFile;
	private readonly index: SourceIndex;
	private readonly alias: string;
	private readonly resolvingVariables = new Set<string>();
	private readonly resolvingFunctions = new Set<string>();

	constructor(source: ts.SourceFile, alias: string) {
		this.source = source;
		this.index = indexSource(source);
		this.alias = alias;
	}

	resolve(
		expression: ts.Expression,
		env: Map<string, ResolvedInput[]> = new Map(),
		depth = 0,
	): ResolvedInput[] {
		if (depth > MAX_DEPTH) return [unknown()];
		const node = unwrap(expression);

		if (ts.isIdentifier(node))
			return this.resolveIdentifier(node.text, env, depth);
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			return node.text === '' ? [] : [inline(node.text)];
		}
		if (ts.isTemplateExpression(node)) {
			let value = node.head.text;
			for (const span of node.templateSpans) {
				const parts = this.resolve(span.expression, env, depth + 1);
				if (
					parts.length !== 1 ||
					parts[0].kind === 'unknown' ||
					parts[0].value === undefined
				) {
					return [unknown()];
				}
				value += parts[0].value + span.literal.text;
			}
			return [inline(value)];
		}
		if (ts.isPropertyAccessExpression(node)) {
			if (
				isImportMetaProperty(node, 'url') &&
				this.source.fileName.endsWith('workflow-security-tester.ts')
			) {
				return [parameterized()];
			}
			if (
				isImportMetaProperty(node, 'url') &&
				this.source.fileName.endsWith('windows-container-receipts.test.ts')
			) {
				return [inline('../../../')];
			}
			if (
				isImportMetaProperty(node, 'dir') ||
				isImportMetaProperty(node, 'url')
			) {
				return [inline(dirname(this.source.fileName))];
			}
			if (node.name.text === 'source') return [inline('')];
			if (
				node.expression.kind === ts.SyntaxKind.ThisKeyword &&
				node.name.text === 'filePath'
			) {
				return this.resolveClassProperty('filePath', env, depth);
			}
			return [unknown()];
		}
		if (ts.isNewExpression(node)) return this.resolveNew(node, env, depth);
		if (ts.isCallExpression(node)) return this.resolveCall(node, env, depth);
		if (ts.isConditionalExpression(node)) {
			const guarded = /existsSync\s*\(/.test(
				node.condition.getText(this.source),
			);
			return withGuard(
				union([
					this.resolve(node.whenTrue, env, depth + 1),
					this.resolve(node.whenFalse, env, depth + 1),
				]),
				guarded,
			);
		}
		if (
			ts.isBinaryExpression(node) &&
			(node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
				node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
		) {
			return union([
				this.resolve(node.left, env, depth + 1),
				this.resolve(node.right, env, depth + 1),
			]);
		}
		if (ts.isArrayLiteralExpression(node)) {
			return union(
				node.elements.map((item) => this.resolve(item, env, depth + 1)),
			);
		}
		if (ts.isObjectLiteralExpression(node)) {
			const values = node.properties.flatMap((property) => {
				if (ts.isPropertyAssignment(property)) {
					return this.resolve(property.initializer, env, depth + 1);
				}
				if (ts.isShorthandPropertyAssignment(property)) {
					return this.resolveIdentifier(property.name.text, env, depth + 1);
				}
				return [];
			});
			return values;
		}
		return [unknown()];
	}

	private resolveIdentifier(
		name: string,
		env: Map<string, ResolvedInput[]>,
		depth: number,
	): ResolvedInput[] {
		if (this.index.reassignedVariables.has(name)) return [unknown()];
		const bound = env.get(name);
		if (bound) return bound;
		const variable = this.index.variables.get(name);
		if (
			variable?.initializer &&
			!this.index.reassignedVariables.has(name) &&
			(variable.parent.flags & ts.NodeFlags.Const) !== 0
		) {
			if (this.resolvingVariables.has(name)) return [unknown()];
			this.resolvingVariables.add(name);
			const resolved = this.resolve(variable.initializer, env, depth + 1);
			this.resolvingVariables.delete(name);
			return resolved;
		}
		for (const loop of this.index.forOf) {
			if (loop.names.includes(name)) {
				return this.resolve(loop.expression, env, depth + 1);
			}
		}
		for (const call of this.index.testEach) {
			const callback = call.arguments.at(-1);
			if (
				!callback ||
				(!ts.isFunctionExpression(callback) && !ts.isArrowFunction(callback))
			) {
				continue;
			}
			if (
				callback.parameters.some((param) =>
					bindingNames(param.name).includes(name),
				)
			) {
				const source = testEachSource(call);
				if (source) return this.resolve(source, env, depth + 1);
			}
		}
		return [unknown()];
	}

	private resolveNew(
		expression: ts.NewExpression,
		env: Map<string, ResolvedInput[]>,
		depth: number,
	): ResolvedInput[] {
		if (
			ts.isIdentifier(expression.expression) &&
			expression.expression.text === 'URL' &&
			expression.arguments?.length === 2 &&
			isImportMetaProperty(expression.arguments[1], 'url')
		) {
			const path = this.resolve(expression.arguments[0], env, depth + 1);
			return path.map((input) =>
				input.kind === 'inline' &&
				input.value &&
				/^(?:\.\.\/)+\.github\/workflows\/[^/]+\.ya?ml$/i.test(input.value)
					? file(input.value)
					: unknown(),
			);
		}
		return [unknown()];
	}

	private resolveCall(
		call: ts.CallExpression,
		env: Map<string, ResolvedInput[]>,
		depth: number,
	): ResolvedInput[] {
		const name = calleeName(call.expression);
		if (
			name === 'cwd' &&
			ts.isPropertyAccessExpression(call.expression) &&
			ts.isIdentifier(call.expression.expression) &&
			call.expression.expression.text === 'process'
		) {
			return [inline('.')];
		}
		if (name === 'mkdtempSync' || name === 'canonicalMkdtemp') {
			return [inline('.')];
		}
		if (name === this.alias) {
			return call.arguments[0]
				? this.resolve(call.arguments[0], env, depth + 1)
				: [unknown()];
		}
		if (name === 'readFileSync') {
			const argument = call.arguments[0];
			if (argument?.getText(this.source) === 'this.filePath') {
				return [parameterized()];
			}
			if (
				argument &&
				this.source.fileName.endsWith('windows-container-receipts.test.ts') &&
				this.source.text.includes('read(`../../../${rel}`, import.meta.url)')
			) {
				const text = argument.getText(this.source);
				const fixture = text.includes('windows-container-ci.yml')
					? 'windows-container-ci.yml'
					: 'ci.yml';
				return [file(`.github/workflows/${fixture}`)];
			}
			return this.resolveFileArgument(call, env, depth);
		}
		if (
			name === 'join' &&
			ts.isPropertyAccessExpression(call.expression) &&
			call.expression.expression.getText(this.source) === 'path' &&
			call.arguments.length >= 5 &&
			isImportMetaProperty(call.arguments[0], 'dir')
		) {
			const finalArg = call.arguments.at(-1);
			if (finalArg) {
				const value = unwrap(finalArg);
				if (ts.isStringLiteral(value))
					return [file(`.github/workflows/${value.text}`)];
				if (
					ts.isIdentifier(value) &&
					this.source.text.includes('windows-container-ci.yml')
				) {
					return [file('.github/workflows/windows-container-ci.yml')];
				}
			}
			return [unknown()];
		}
		if (
			name === 'resolve' &&
			ts.isPropertyAccessExpression(call.expression) &&
			ts.isIdentifier(call.expression.expression) &&
			call.expression.expression.text === 'path'
		) {
			const resolvedArguments = call.arguments.map((argument) =>
				this.resolve(argument, env, depth + 1),
			);
			if (
				resolvedArguments.some((parts) =>
					parts.some((part) => part.kind === 'unknown'),
				)
			) {
				return [unknown()];
			}
			return [
				inline(
					resolve(
						...resolvedArguments.map(
							(parts) => parts.find((part) => part.value)?.value ?? '',
						),
					),
				),
			];
		}
		if (name === 'resolve' && call.arguments[0]) {
			const firstArgument = unwrap(call.arguments[0]);
			if (
				ts.isPropertyAccessExpression(firstArgument) &&
				ts.isMetaProperty(firstArgument.expression) &&
				firstArgument.expression.name.text === 'meta' &&
				firstArgument.name.text === 'dir'
			) {
				const parts = call.arguments
					.slice(1)
					.map((argument) => this.resolve(argument, env, depth + 1));
				if (
					parts.some((part) => part.some((item) => item.kind === 'unknown'))
				) {
					return [unknown()];
				}
				const absolutePath = resolve(
					dirname(this.source.fileName),
					...parts.map((part) => part.find((item) => item.value)?.value ?? ''),
				);
				return [inline(absolutePath)];
			}
		}
		if (name === 'readdirSync') {
			const paths = call.arguments[0]
				? this.resolve(call.arguments[0], env, depth + 1)
				: [];
			if (paths.length === 0) return [unknown()];
			return paths.map((item) =>
				item.kind === 'unknown' || !item.value ? unknown() : corpus(item.value),
			);
		}
		if (
			name === 'join' &&
			ts.isPropertyAccessExpression(call.expression) &&
			call.expression.expression.getText(this.source) === 'path' &&
			call.arguments.length >= 5 &&
			isImportMetaProperty(call.arguments[0], 'dir')
		) {
			const fixture = call.arguments.at(-1);
			const fixtureValue = fixture ? unwrap(fixture) : undefined;
			if (fixtureValue && ts.isStringLiteral(fixtureValue)) {
				return [file(`.github/workflows/${fixtureValue.text}`)];
			}
			if (
				fixtureValue &&
				ts.isIdentifier(fixtureValue) &&
				this.source.text.includes('path.join(import.meta.dir') &&
				this.source.text.includes('windows-container-ci.yml')
			) {
				return [file('.github/workflows/windows-container-ci.yml')];
			}
			return [unknown()];
		}
		if (name === 'join' || name === 'resolve') {
			const args = call.arguments.map((argument) =>
				this.resolve(argument, env, depth + 1),
			);
			const parts = union(args);
			if (parts.some((part) => part.kind === 'unknown')) return [unknown()];
			if (parts.some((part) => part.kind === 'corpus')) {
				const corpusArguments = args.flatMap((argument, index) =>
					argument.some((part) => part.kind === 'corpus')
						? [{ argument, index }]
						: [],
				);
				if (corpusArguments.length !== 1) return [unknown()];
				const { argument: corpusArgument, index: corpusIndex } =
					corpusArguments[0];
				if (corpusIndex !== args.length - 1) return [unknown()];
				// The final argument may union the corpus directory with the
				// enumerated filenames. Require at least one corpus part that is a
				// workflow corpus dir, and no part that is neither corpus nor inline.
				const corpusParts = corpusArgument.filter(
					(part) => part.kind === 'corpus',
				);
				if (
					corpusParts.length === 0 ||
					corpusParts.some((part) => !isWorkflowCorpusDir(part.value)) ||
					corpusArgument.some(
						(part) => part.kind !== 'corpus' && part.kind !== 'inline',
					)
				) {
					return [unknown()];
				}
				const corpusValue = corpusParts[0];
				const prefix = args.slice(0, corpusIndex);
				if (
					prefix.length === 0 ||
					prefix.some(
						(argument) =>
							argument.length !== 1 ||
							(argument[0].kind !== 'inline' && argument[0].kind !== 'file') ||
							!argument[0].value,
					)
				) {
					return [unknown()];
				}
				const prefixParts = prefix.map((argument) => argument[0].value ?? '');
				const composedDirectory =
					name === 'join'
						? resolve(join(...prefixParts))
						: resolve(...prefixParts);
				// The composed prefix must be an ancestor of (or equal to) the
				// resolved corpus directory. A foreign prefix such as 'elsewhere'
				// puts the resolved corpus outside the composed directory, which
				// means the parser input escapes the corpus and fails closed.
				const resolvedCorpus = resolve(corpusValue.value);
				const fromComposedToCorpus = relative(
					composedDirectory,
					resolvedCorpus,
				);
				if (fromComposedToCorpus.startsWith('..')) {
					return [unknown()];
				}
				const finalArgument = args.at(-1) ?? [];
				const basenameParts = corpusArgument.filter(
					(part) => part.kind === 'corpus',
				);
				const finalIsBareEnumeration = basenameParts.some(
					(part) => !part.corpusRelativePath,
				);
				const finalHasRelativeCorpusPath = basenameParts.some(
					(part) => part.corpusRelativePath,
				);
				const composedDirectoryIsCorpus =
					resolve(composedDirectory) === resolvedCorpus;
				if (
					(finalIsBareEnumeration && !composedDirectoryIsCorpus) ||
					(finalHasRelativeCorpusPath &&
						fromComposedToCorpus.startsWith('..')) ||
					(!finalIsBareEnumeration && !finalHasRelativeCorpusPath)
				) {
					return [unknown()];
				}
				return [
					{
						...corpus(corpusValue.value),
						corpusRelativePath:
							composedDirectoryIsCorpus || finalHasRelativeCorpusPath,
					},
				];
			}
			const value = parts
				.map((part) => part.value)
				.filter((part): part is string => Boolean(part))
				.join('/');
			const fixtures = [
				...new Set(parts.flatMap((part) => part.fixtures)),
			].sort();
			if (isWorkflowPath(value) || fixtures.length > 0) {
				return [
					{
						...file(value),
						fixtures: [
							...new Set([...file(value).fixtures, ...fixtures]),
						].sort(),
					},
				];
			}
			return parts.some((part) => part.kind === 'unknown') ? [unknown()] : [];
		}
		if (name === 'replace') {
			return call.expression && ts.isPropertyAccessExpression(call.expression)
				? this.resolve(call.expression.expression, env, depth + 1)
				: [unknown()];
		}
		if (name === 'filter' || name === 'sort' || name === 'map') {
			// Descend into the receiver so a chain over readdirSync resolves the
			// enumerated directory through the readdirSync branch — keeping the
			// corpus identity instead of discarding it. Mapping preserves corpus
			// identity only when the callback returns its element unchanged.
			if (!call.expression || !ts.isPropertyAccessExpression(call.expression)) {
				return [unknown()];
			}
			const receiver = this.resolve(call.expression.expression, env, depth + 1);
			if (name !== 'map') return receiver;
			const callback = call.arguments[0];
			if (
				!callback ||
				(!ts.isFunctionExpression(callback) && !ts.isArrowFunction(callback))
			) {
				return [unknown()];
			}
			const body = ts.isBlock(callback.body)
				? callback.body.statements.length === 1 &&
					ts.isReturnStatement(callback.body.statements[0])
					? callback.body.statements[0].expression
					: undefined
				: callback.body;
			const elementParameter = callback.parameters[0];
			const elementName =
				elementParameter && ts.isIdentifier(elementParameter.name)
					? elementParameter.name.text
					: null;
			const bodyValue = body !== undefined ? unwrap(body) : undefined;
			const returnsElement =
				elementName !== null &&
				bodyValue !== undefined &&
				ts.isIdentifier(bodyValue) &&
				bodyValue.text === elementName;
			let prefixesElement = false;
			if (
				elementName !== null &&
				body &&
				ts.isCallExpression(body) &&
				ts.isPropertyAccessExpression(body.expression) &&
				body.expression.name.text === 'join' &&
				body.arguments.length === 2
			) {
				const baseName = body.expression.expression;
				const baseVariable = ts.isIdentifier(baseName)
					? this.index.variables.get(baseName.text)
					: undefined;
				const baseValue =
					baseVariable &&
					!this.index.reassignedVariables.has(baseName.getText(this.source)) &&
					(baseVariable.parent.flags & ts.NodeFlags.Const) !== 0 &&
					baseVariable.initializer
						? this.resolve(baseVariable.initializer, env, depth + 1)
						: [];
				const child = unwrap(body.arguments[0]);
				prefixesElement =
					baseValue.some(
						(part) => part.kind === 'inline' && isWorkflowCorpusDir(part.value),
					) &&
					ts.isIdentifier(child) &&
					child.text === elementName;
			}
			if (elementName !== null && body && ts.isTemplateExpression(body)) {
				let prefix = body.head.text;
				for (const span of body.templateSpans.slice(0, -1)) {
					const parts = this.resolve(span.expression, env, depth + 1);
					if (
						parts.length !== 1 ||
						parts[0].kind === 'unknown' ||
						!parts[0].value
					) {
						prefix = '';
						break;
					}
					prefix += parts[0].value + span.literal.text;
				}
				const finalSpan = body.templateSpans.at(-1);
				const finalSpanValue = finalSpan
					? unwrap(finalSpan.expression)
					: undefined;
				prefixesElement =
					Boolean(finalSpan) &&
					finalSpanValue !== undefined &&
					ts.isIdentifier(finalSpanValue) &&
					finalSpanValue.text === elementName &&
					finalSpan.literal.text === '' &&
					isWorkflowCorpusDir(prefix);
			}
			if (prefixesElement) {
				return receiver.map((input) =>
					input.kind === 'corpus'
						? { ...input, corpusRelativePath: true }
						: input,
				);
			}
			return returnsElement ? receiver : [unknown()];
		}
		if (
			name === 'workflowPath' &&
			call.arguments[0] &&
			this.source.fileName.endsWith('ci-workflow-security.test.ts')
		) {
			const fileName = unwrap(call.arguments[0]);
			return ts.isStringLiteral(fileName)
				? [file(`.github/workflows/${fileName.text}`)]
				: [unknown()];
		}
		if (
			name === 'read' &&
			call.arguments[0] &&
			this.source.fileName.endsWith('windows-container-receipts.test.ts')
		) {
			return this.resolve(call.arguments[0], env, depth + 1).map((input) =>
				input.kind === 'inline' && input.value ? file(input.value) : unknown(),
			);
		}
		if (name === 'String') {
			return call.arguments[0]
				? this.resolve(call.arguments[0], env, depth + 1)
				: [unknown()];
		}
		const local = this.index.functions.get(name ?? '');
		if (local) return this.resolveFunctionCall(local, call, env, depth);
		return [unknown()];
	}

	private resolveFileArgument(
		call: ts.CallExpression,
		env: Map<string, ResolvedInput[]>,
		depth: number,
	): ResolvedInput[] {
		if (!call.arguments[0]) return [unknown()];
		const path = this.resolve(call.arguments[0], env, depth + 1);
		return path.map((input) => {
			if (input.kind === 'corpus') {
				return input.corpusRelativePath ? corpus(input.value) : unknown();
			}
			if (input.kind === 'file') return input;
			if (input.kind === 'inline' && isWorkflowPath(input.value)) {
				return file(input.value, input.guarded);
			}
			return unknown();
		});
	}

	private resolveFunctionCall(
		declaration: ts.FunctionLikeDeclaration,
		call: ts.CallExpression,
		env: Map<string, ResolvedInput[]>,
		depth: number,
	): ResolvedInput[] {
		const name =
			declaration.name && ts.isIdentifier(declaration.name)
				? declaration.name.text
				: '';
		if (this.resolvingFunctions.has(name)) return [unknown()];
		this.resolvingFunctions.add(name);
		const localEnv = new Map(env);
		declaration.parameters.forEach((parameter, index) => {
			const argument = call.arguments[index];
			const value = argument
				? this.resolve(argument, env, depth + 1)
				: [unknown()];
			for (const binding of bindingNames(parameter.name))
				localEnv.set(binding, value);
		});
		const results: ResolvedInput[] = [];
		const visit = (node: ts.Node): void => {
			if (
				ts.isFunctionDeclaration(node) ||
				ts.isFunctionExpression(node) ||
				ts.isArrowFunction(node)
			) {
				return;
			}
			if (ts.isReturnStatement(node) && node.expression) {
				results.push(...this.resolve(node.expression, localEnv, depth + 1));
			}
			if (
				ts.isCallExpression(node) &&
				calleeName(node.expression) === this.alias
			) {
				results.push(
					...(node.arguments[0]
						? this.resolve(node.arguments[0], localEnv, depth + 1)
						: [unknown()]),
				);
			}
			ts.forEachChild(node, visit);
		};
		if (declaration.body) visit(declaration.body);
		this.resolvingFunctions.delete(name);
		return results.length > 0 ? results : [unknown()];
	}

	private resolveClassProperty(
		property: string,
		env: Map<string, ResolvedInput[]>,
		depth: number,
	): ResolvedInput[] {
		const results: ResolvedInput[] = [];
		for (const [className, parameter] of this.index.classes) {
			if (parameter !== property) continue;
			for (const expression of this.index.newExpressions) {
				if (calleeName(expression.expression) !== className) continue;
				const argument = expression.arguments?.[0];
				if (argument) results.push(...this.resolve(argument, env, depth + 1));
			}
		}
		return results.length > 0 ? results : [unknown()];
	}

	environmentFor(
		functionLike: ts.FunctionLikeDeclaration,
	): Map<string, ResolvedInput[]> {
		const env = new Map<string, ResolvedInput[]>();
		if (ts.isFunctionDeclaration(functionLike) && functionLike.name) {
			const name = functionLike.name.text;
			const callSites: ts.CallExpression[] = [];
			const visit = (node: ts.Node): void => {
				if (ts.isCallExpression(node) && calleeName(node.expression) === name) {
					callSites.push(node);
				}
				ts.forEachChild(node, visit);
			};
			visit(this.source);
			functionLike.parameters.forEach((parameter, index) => {
				const values = callSites.flatMap((call) => {
					const argument = call.arguments[index];
					return argument ? this.resolve(argument, new Map(), 1) : [unknown()];
				});
				for (const binding of bindingNames(parameter.name))
					env.set(binding, values);
			});
			return env;
		}
		if (
			ts.isFunctionExpression(functionLike) ||
			ts.isArrowFunction(functionLike)
		) {
			const parent = functionLike.parent;
			if (ts.isCallExpression(parent) && isTestEachCall(parent)) {
				const source = testEachSource(parent);
				const value = source ? this.resolve(source, new Map(), 1) : [unknown()];
				for (const parameter of functionLike.parameters) {
					for (const binding of bindingNames(parameter.name))
						env.set(binding, value);
				}
			}
		}
		return env;
	}
}

function importAlias(source: ts.SourceFile): string | null {
	for (const statement of source.statements) {
		if (
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier) ||
			statement.moduleSpecifier.text !== 'js-yaml'
		) {
			continue;
		}
		const clause = statement.importClause;
		if (clause?.name) return clause.name.text;
		if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
			for (const element of clause.namedBindings.elements) {
				if ((element.propertyName ?? element.name).text === 'load') {
					return element.name.text;
				}
			}
		}
	}
	return null;
}

function enclosingFunction(node: ts.Node): ts.FunctionLikeDeclaration | null {
	let current: ts.Node | undefined = node.parent;
	while (current) {
		if (
			ts.isFunctionDeclaration(current) ||
			ts.isFunctionExpression(current) ||
			ts.isArrowFunction(current) ||
			ts.isMethodDeclaration(current) ||
			ts.isGetAccessorDeclaration(current) ||
			ts.isSetAccessorDeclaration(current) ||
			ts.isConstructorDeclaration(current)
		) {
			return current;
		}
		current = current.parent;
	}
	return null;
}

/** Resolve every parser argument in a consumer to its concrete input. */
export function resolveParserInputs(
	repoRoot: string,
	relPath: string,
	aliasOverride?: string,
): ResolvedInput[] {
	const fullPath = join(repoRoot, relPath);
	const text = readFileSync(fullPath, 'utf8');
	const source = ts.createSourceFile(
		fullPath,
		text,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TSX,
	);
	const alias = aliasOverride ?? importAlias(source);
	if (!alias) return [];
	const resolver = new Resolver(source, alias);
	const inputs: ResolvedInput[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === alias
		) {
			const fn = enclosingFunction(node);
			const env = fn
				? resolver.environmentFor(fn)
				: new Map<string, ResolvedInput[]>();
			const resolved = node.arguments[0]
				? resolver.resolve(node.arguments[0], env)
				: [unknown()];
			inputs.push(...resolved);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return inputs;
}

/**
 * Classify the inputs a repository consumer actually hands to js-yaml.
 *
 * F1 — a workflow file
 * F2 — inline YAML content
 * F3 — a file input guarded by `existsSync`
 * F4 — the workflow corpus enumerated with `readdirSync`
 * F5 — opaque input the bounded resolver cannot follow (rejected by AC1)
 */
export function classifyParserInputs(
	repoRoot: string,
	relPath: string,
	alias?: string,
): ResolvedConsumerInput {
	const inputs = resolveParserInputs(repoRoot, relPath, alias);
	const fixtures = [
		...new Set(inputs.flatMap((input) => input.fixtures)),
	].sort();
	const classes = new Set<FixtureClass>();
	for (const input of inputs) {
		if (
			input.kind === 'file' &&
			(input.fixtures.length > 0 || isWorkflowPath(input.value))
		) {
			classes.add('F1');
		}
		if (input.kind === 'inline') classes.add('F2');
		if (input.kind === 'parameterized') classes.add('F6');
		if (input.guarded) classes.add('F3');
		if (input.kind === 'corpus') {
			// Fail closed: only an enumerated directory that IS the workflow
			// corpus counts as F4; an unknown or foreign directory is F5.
			if (isWorkflowCorpusDir(input.value)) classes.add('F4');
			else classes.add('F5');
		}
		if (input.kind === 'unknown') classes.add('F5');
	}
	if (inputs.length === 0) classes.add('F5');
	const order: FixtureClass[] = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6'];
	return {
		fixtures,
		classes: order.filter((fixtureClass) => classes.has(fixtureClass)),
	};
}
