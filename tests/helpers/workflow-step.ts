/**
 * Load a workflow and execute one of its real `run:` steps, so a test pins the
 * behavior of the shipped script and not a copy of it.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { load } from 'js-yaml';
import { bashCommand } from './bash';

const WORKFLOWS = path.join(import.meta.dir, '../../.github/workflows');

export interface WorkflowStep {
	name?: string;
	id?: string;
	if?: string;
	uses?: string;
	run?: string;
	shell?: string;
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
		...process.env,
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
