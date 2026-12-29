/**
 * Source analysis for the #4220 spawn-site guard
 * (`agent-shell-marker-sites-4220.test.ts`).
 *
 * `analyzeSpawnSites` takes a source text and returns each call that starts a
 * process, with its enclosing function and whether that call carries the mark.
 *
 * A call starts a process when its callee name is in `SPAWN_NAMES` (directly
 * or through a seam), or is a name imported from `child_process`. A new seam
 * under another name is not seen.
 *
 * A call is marked when `agentChildEnvOverrides(...)` is called:
 * - in the call's own argument list; or
 * - in the initialiser of, or an assignment to, an options variable that the
 *   call passes and that the enclosing function declares; or
 * - one step further, in an `env` or `envOverrides` variable inside those
 *   options, declared in the same function.
 * It is not marked when a later entry of the same object literal can hide the
 * mark. Not seen: a later assignment that hides it, or a later spread next to
 * an `env` variable that holds it.
 *
 * The enclosing function is the nearest one with a name. Anonymous callbacks
 * (a promise executor, for example) belong to it.
 */
import ts from 'typescript';

export const MARK = 'agentChildEnvOverrides';

const SPAWN_NAMES = new Set([
	'spawn',
	'spawnSync',
	'bunSpawn',
	'bunSpawnSync',
	'execFile',
	'execFileSync',
	'execFileAsync',
	'execSync',
	'fork',
	'asyncSpawn',
	'spawnRunner',
	'spawnSyncImpl',
]);

export interface SpawnCall {
	/** Enclosing function name, or `<module>`. */
	fn: string;
	/** 1-based position among the file's spawn calls in that function. */
	ordinal: number;
	marked: boolean;
	/** String literals of the call's array arguments (a git subcommand). */
	words: string[];
}

function arrayWords(call: ts.CallExpression): string[] {
	return call.arguments
		.filter(ts.isArrayLiteralExpression)
		.flatMap((array) => array.elements.filter(ts.isStringLiteral))
		.map((word) => word.text);
}

/** Names that `child_process` imports bind locally (`spawn as nodeSpawn`). */
function childProcessImports(tree: ts.SourceFile): {
	any: boolean;
	names: Set<string>;
} {
	const names = new Set<string>();
	let any = false;
	for (const statement of tree.statements) {
		if (!ts.isImportDeclaration(statement)) continue;
		const from = (statement.moduleSpecifier as ts.StringLiteral).text;
		if (!/^(node:)?child_process$/.test(from)) continue;
		if (statement.importClause?.isTypeOnly) continue;
		any = true;
		const bindings = statement.importClause?.namedBindings;
		if (bindings && ts.isNamedImports(bindings)) {
			for (const element of bindings.elements) {
				const imported = (element.propertyName ?? element.name).text;
				if (!element.isTypeOnly && /^(spawn|exec|fork)/.test(imported)) {
					names.add(element.name.text);
				}
			}
		}
	}
	return { any, names };
}

function functionName(node: ts.Node): string | null {
	if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
		return node.name?.getText() ?? null;
	}
	if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
		const parent = node.parent;
		if (
			ts.isVariableDeclaration(parent) ||
			ts.isPropertyAssignment(parent) ||
			ts.isPropertyDeclaration(parent)
		) {
			return parent.name.getText();
		}
	}
	return null;
}

function enclosing(node: ts.Node): { name: string; scope: ts.Node } {
	let current = node.parent;
	while (current && !ts.isSourceFile(current)) {
		const name = functionName(current);
		if (name !== null) return { name, scope: current };
		current = current.parent;
	}
	return { name: '<module>', scope: node.getSourceFile() };
}

/** Whether `node`, an entry or a spread value, can set the property `name`. */
function canSet(node: ts.Node, name: string): boolean {
	if (ts.isSpreadAssignment(node) || ts.isParenthesizedExpression(node)) {
		return canSet(node.expression, name);
	}
	if (ts.isConditionalExpression(node)) {
		return canSet(node.whenTrue, name) || canSet(node.whenFalse, name);
	}
	if (ts.isObjectLiteralExpression(node)) {
		return node.properties.some((property) => canSet(property, name));
	}
	// An expression that is not a literal can hold any property.
	return !ts.isObjectLiteralElement(node) || node.name?.getText() === name;
}

function mentionsMark(node: ts.Node): boolean {
	if (ts.isCallExpression(node)) {
		const callee = ts.isPropertyAccessExpression(node.expression)
			? node.expression.name
			: node.expression;
		if (ts.isIdentifier(callee) && callee.text === MARK) return true;
	}
	if (ts.isObjectLiteralExpression(node)) {
		return node.properties.some((property, index) => {
			if (!mentionsMark(property)) return false;
			const later = node.properties.slice(index + 1);
			if (ts.isSpreadAssignment(property)) return later.length === 0;
			const name = property.name.getText();
			return !later.some((next) => canSet(next, name));
		});
	}
	return ts.forEachChild(node, mentionsMark) ?? false;
}

interface Value {
	value: ts.Expression;
	/** Assigned to `.env` or `.envOverrides`, so a bare name is an env. */
	isEnv: boolean;
}

/** Initialisers and assigned values of `name` inside `scope`. */
function valuesOf(scope: ts.Node, name: string): Value[] {
	const values: Value[] = [];
	const visit = (node: ts.Node): void => {
		if (
			ts.isVariableDeclaration(node) &&
			ts.isIdentifier(node.name) &&
			node.name.text === name &&
			node.initializer
		) {
			values.push({ value: node.initializer, isEnv: false });
		}
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken
		) {
			let target: ts.Expression = node.left;
			while (
				ts.isPropertyAccessExpression(target) ||
				ts.isElementAccessExpression(target)
			) {
				target = target.expression;
			}
			if (ts.isIdentifier(target) && target.text === name) {
				values.push({
					value: node.right,
					isEnv:
						ts.isPropertyAccessExpression(node.left) &&
						/^env(Overrides)?$/.test(node.left.name.text),
				});
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(scope);
	return values;
}

/**
 * Variables an options expression takes its content from: itself, a spread,
 * or (with `envOnly`) only what feeds `env` and `envOverrides`.
 */
function optionNames(expression: ts.Node, envOnly: boolean): string[] {
	const names: string[] = [];
	const walk = (node: ts.Node, inEnv: boolean): void => {
		if (ts.isIdentifier(node)) {
			if (inEnv || !envOnly) names.push(node.text);
		} else if (ts.isObjectLiteralExpression(node)) {
			for (const property of node.properties) {
				if (ts.isSpreadAssignment(property)) {
					walk(property.expression, inEnv);
				} else if (ts.isShorthandPropertyAssignment(property)) {
					if (/^env(Overrides)?$/.test(property.name.text)) {
						names.push(property.name.text);
					}
				} else if (
					ts.isPropertyAssignment(property) &&
					/^env(Overrides)?$/.test(property.name.getText())
				) {
					walk(property.initializer, true);
				}
			}
		} else if (
			ts.isAsExpression(node) ||
			ts.isParenthesizedExpression(node) ||
			ts.isNonNullExpression(node)
		) {
			walk(node.expression, inEnv);
		} else if (ts.isConditionalExpression(node)) {
			walk(node.whenTrue, inEnv);
			walk(node.whenFalse, inEnv);
		}
	};
	walk(expression, false);
	return names;
}

function isMarked(call: ts.CallExpression, scope: ts.Node): boolean {
	if (call.arguments.some(mentionsMark)) return true;
	// A module-level call has no enclosing function to declare options in.
	if (ts.isSourceFile(scope)) return false;
	return call.arguments
		.flatMap((argument) => optionNames(argument, false))
		.flatMap((name) => valuesOf(scope, name))
		.some(
			({ value, isEnv }) =>
				mentionsMark(value) ||
				optionNames(value, !isEnv).some((name) =>
					valuesOf(scope, name).some((inner) => mentionsMark(inner.value)),
				),
		);
}

export function analyzeSpawnSites(file: string, text: string): SpawnCall[] {
	const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
	const imports = childProcessImports(tree);
	const calls: SpawnCall[] = [];
	const counts = new Map<string, number>();

	const startsProcess = (callee: ts.Expression): boolean => {
		if (ts.isIdentifier(callee)) {
			return (
				SPAWN_NAMES.has(callee.text) ||
				imports.names.has(callee.text) ||
				// Callers of spawn-helper's `spawnAsync` rely on the helper.
				(callee.text === 'spawnAsync' && imports.any)
			);
		}
		if (ts.isPropertyAccessExpression(callee)) {
			const name = callee.name.text;
			return (
				SPAWN_NAMES.has(name) ||
				(name === 'spawnAsync' && imports.any) ||
				(name === 'exec' && /child_process/.test(callee.expression.getText()))
			);
		}
		// `getExecFileAsync()(file, args, options)`: the outer call spawns.
		return (
			ts.isCallExpression(callee) &&
			/getExecFileAsync$/.test(callee.expression.getText())
		);
	};

	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && startsProcess(node.expression)) {
			const { name, scope } = enclosing(node);
			const ordinal = (counts.get(name) ?? 0) + 1;
			counts.set(name, ordinal);
			calls.push({
				fn: name,
				ordinal,
				marked: isMarked(node, scope),
				words: arrayWords(node),
			});
		}
		ts.forEachChild(node, visit);
	};
	visit(tree);
	return calls;
}
