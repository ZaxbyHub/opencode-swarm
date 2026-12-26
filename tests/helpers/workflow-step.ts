/**
 * Load a workflow and execute one of its real `run:` steps, so a test pins the
 * behavior of the shipped script and not a copy of it.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { load } from 'js-yaml';
import { bashCommand } from './bash';
import { envWithoutGitRedirects } from './hermetic-git-env';

const WORKFLOWS = path.join(import.meta.dir, '../../.github/workflows');

export interface WorkflowStep {
	name?: string;
	id?: string;
	if?: string;
	uses?: string;
	run?: string;
	shell?: string;
	'continue-on-error'?: boolean;
	env?: Record<string, string>;
	with?: Record<string, unknown>;
}

export interface WorkflowJob {
	if?: string;
	needs?: string[];
	outputs?: Record<string, string>;
	steps: WorkflowStep[];
}

/** The jobs of ci.yml. */
export function loadCiJobs(): Record<string, WorkflowJob> {
	const text = fs.readFileSync(path.join(WORKFLOWS, 'ci.yml'), 'utf8');
	return (load(text) as { jobs: Record<string, WorkflowJob> }).jobs;
}

export function stepNamed(job: WorkflowJob, name: string): WorkflowStep {
	const step = job.steps.find((candidate) => candidate.name === name);
	if (!step) throw new Error(`workflow step not found: ${name}`);
	return step;
}

export interface StepRun {
	status: number | null;
	stdout: string;
	stderr: string;
	/** The lines the step wrote to $GITHUB_OUTPUT. */
	outputs: string[];
}

/**
 * Run a step script as GitHub runs `shell: bash`. `scratch` holds the script,
 * RUNNER_TEMP and the runner command files; `stubDir` is put on PATH first.
 */
export function runStepScript(
	script: string,
	options: {
		cwd: string;
		scratch: string;
		env?: Record<string, string>;
		stubDir?: string;
		timeoutMs?: number;
	},
): StepRun {
	const scriptFile = path.join(options.scratch, 'step.sh');
	const outputFile = path.join(options.scratch, 'github-output');
	fs.writeFileSync(scriptFile, script);
	fs.writeFileSync(outputFile, '');
	const env: Record<string, string | undefined> = {
		...envWithoutGitRedirects(),
		RUNNER_TEMP: options.scratch,
		GITHUB_OUTPUT: outputFile,
		...options.env,
	};
	if (options.stubDir) {
		const key =
			Object.keys(env).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
		env[key] = `${options.stubDir}${path.delimiter}${env[key] ?? ''}`;
	}
	const [command, ...args] = bashCommand(
		'--noprofile',
		'--norc',
		'-e',
		'-o',
		'pipefail',
		scriptFile,
	);
	const result = spawnSync(command, args, {
		cwd: options.cwd,
		env: env as NodeJS.ProcessEnv,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
		timeout: options.timeoutMs ?? 30_000,
		killSignal: 'SIGKILL',
	});
	// A timeout or a failed spawn. The kill reaches bash only; the outer test
	// runner bounds any process the script left behind.
	if (result.error) {
		const code = (result.error as NodeJS.ErrnoException).code;
		throw new Error(
			`workflow step did not finish: ${code ?? result.error.message}, signal ${result.signal}\n${String(result.stderr ?? '').slice(-2000)}`,
		);
	}
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
		outputs: fs
			.readFileSync(outputFile, 'utf8')
			.split('\n')
			.filter((line) => line !== ''),
	};
}

/**
 * Evaluate an `if:` condition with GitHub's rule that a condition naming no
 * status function is also bound to success(). Reads string comparisons, `&&`,
 * `||`, `!` and parentheses; throws on a name it has no value for.
 */
export function evaluateIf(
	condition: string | undefined,
	state: {
		failed?: boolean;
		cancelled?: boolean;
		values?: Record<string, string>;
	},
): boolean {
	const failed = state.failed ?? false;
	const cancelled = state.cancelled ?? false;
	const status: Record<string, boolean> = {
		success: !failed && !cancelled,
		failure: failed && !cancelled,
		cancelled,
		always: true,
	};
	const source = (condition ?? '')
		.trim()
		.replace(/^\$\{\{([\s\S]*)\}\}$/, '$1')
		.trim();
	if (source === '') return status.success;
	const token =
		/\s*(?:'((?:[^']|'')*)'|(&&|\|\||==|!=|!|\(|\))|([A-Za-z_][\w.-]*)(\(\))?)\s*/y;
	const parts: string[] = [];
	let namesStatus = false;
	while (token.lastIndex < source.length) {
		const at = token.lastIndex;
		const match = token.exec(source);
		if (!match) throw new Error(`unreadable condition at ${at}: ${source}`);
		const [, literal, operator, name, call] = match;
		if (literal !== undefined) {
			parts.push(JSON.stringify(literal.replaceAll("''", "'")));
		} else if (operator !== undefined) {
			parts.push(operator);
		} else if (call) {
			if (!(name in status)) throw new Error(`unknown function ${name}()`);
			namesStatus = true;
			parts.push(String(status[name]));
		} else {
			const value = state.values?.[name];
			if (value === undefined) throw new Error(`no value for ${name}`);
			parts.push(JSON.stringify(value));
		}
	}
	const result = Boolean(new Function(`return (${parts.join(' ')});`)());
	return namesStatus ? result : result && status.success;
}
