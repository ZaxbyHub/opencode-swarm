import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from './bash';
import type { TraceRepo } from './trace-check-repo';

/**
 * Fixture builder for the protocol 3.2.0 plan-critic loop rules of
 * `trace-check.sh` (plan-rounds-complete, plan-progress-state,
 * plan-consult-recorded, plan-breaker-grant, plan-consult-approach,
 * plan-frozen, plan-round-after-approval, amendment-cycles, plan-size), the
 * `ladder` subcommand and `record-round.sh`.
 *
 * Every round reply carries a valid `dispatch:` line and a `gate-types:`
 * binding inside `## Reviewed SHA / diff hash`, and the state.md gate row binds
 * the plan-critic APPROVE to the fixture HEAD, so the older phase-3 rules stay
 * green and a test sees only the rule it targets.
 */
export const SCRIPTS_DIR = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts',
);
export const TRACE_CHECK = path.join(SCRIPTS_DIR, 'trace-check.sh');
export const RECORD_ROUND = path.join(SCRIPTS_DIR, 'record-round.sh');
/** Kill bound for one script run (a phase-3 pass takes ~8 s on Git Bash). */
export const SPAWN_TIMEOUT_MS = 120_000;
/** Per-test bound; a test makes at most four script runs. */
export const TEST_TIMEOUT_MS = 480_000;

export interface Progress {
	closed?: string;
	narrowed?: string;
	widened?: string;
	reopened?: string;
	new?: string;
	newOnUnchanged?: string;
	open: number;
	checks?: string;
}

/** A protocol 3.2.0 progress line; an omitted or empty list is `none`. */
export function progress(p: Progress): string {
	const l = (v?: string) => (v && v.length > 0 ? v : 'none');
	return `progress: closed=${l(p.closed)} narrowed=${l(p.narrowed)} widened=${l(p.widened)} reopened=${l(p.reopened)} new=${l(p.new)} new_on_unchanged=${l(p.newOnUnchanged)} open=${p.open} blocking_checks=${l(p.checks)}`;
}

export interface Round {
	verdict?: string;
	/** The raw `progress:` line (or any text placed where it goes). */
	progress?: string;
	/** Finding lines without the list marker, e.g. `PC-1 | BLOCKING | x`. */
	findings?: string[];
	/** Replaces the single `## Round N` heading line (heading tests). */
	heading?: string;
}

export function replyText(repo: TraceRepo, round: number, r: Round): string {
	const lines = [
		'## Reviewed SHA / diff hash',
		`reviewed-commit: ${repo.head}`,
		`tree-id: ${repo.tree}`,
		`dispatch: subagent_type=swarm-plan-critic invocation=pc-r${round}`,
		'gate-types: absent',
		r.heading ?? `## Round ${round}`,
		`round ${round}`,
		'## Verdict',
		r.verdict ?? 'NEEDS_REVISION',
		'## Check replay',
		'replayed',
		'## Findings',
	];
	if (r.progress !== undefined) lines.push(r.progress);
	for (const f of r.findings ?? []) lines.push(`- ${f}`);
	lines.push('OWNER: None');
	return `${lines.join('\n')}\n`;
}

export interface LadderTraceOptions {
	protocol?: '3.2.0' | '3.1.0' | '3.0.0';
	/** Extra `key: value` lines for state.md (rounds-carried, plan-approved-*). */
	stateExtra?: string[];
	/** Absolute number of the first round in `rounds` (default 1). */
	firstRound?: number;
	/** Rounds in order; the last one is the live 06-critic-review.md. */
	rounds: Round[];
	/** 06a-findings-ledger.md content; null or omitted writes no ledger. */
	ledger?: string | null;
	/** Absolute round numbers whose archive file is not written. */
	omitArchives?: number[];
	fixPlanExtra?: string;
	approvedPlan?: string;
}

export function stateText(
	repo: TraceRepo,
	protocol: string,
	extra: string[] = [],
): string {
	return [
		'# Trace State: issue-1',
		`protocol: ${protocol}`,
		'phase: 3',
		'tier: S',
		'classification: VALID',
		'base-ref: main',
		`base-sha: ${repo.head}`,
		'freshness: synced',
		`phase0-tree-id: ${repo.tree}`,
		`checkpoint-tree-id: ${repo.tree}`,
		'handshake: MATCH',
		'tools: none',
		'merge: AWAITING_USER_APPROVAL',
		'next-action: test',
		...extra,
		'',
		'## Gates',
		'| gate | verdict | reviewed-commit | tree-id | artifact |',
		'|---|---|---|---|---|',
		`| plan-critic | APPROVE | ${repo.head} | ${repo.tree} | 06-critic-review.md |`,
		'',
	].join('\n');
}

/** Writes a fresh trace; returns its directory. */
export function writeLadderTrace(
	repo: TraceRepo,
	opts: LadderTraceOptions,
): string {
	const dir = repo.freshTraceDir();
	const first = opts.firstRound ?? 1;
	fs.writeFileSync(
		path.join(dir, 'state.md'),
		stateText(repo, opts.protocol ?? '3.2.0', opts.stateExtra),
	);
	fs.writeFileSync(
		path.join(dir, '05-fix-plan.md'),
		`## Selected Fix\nx\n## Candidate Fixes\nx\n## Impact Analysis\nx\n## Anticipated Defect-Class Sweep (Phase 4.2)\nx\n${opts.fixPlanExtra ?? ''}`,
	);
	fs.writeFileSync(
		path.join(dir, '07-approved-plan.md'),
		opts.approvedPlan ?? '## Plan\nx\n',
	);
	const last = first + opts.rounds.length - 1;
	opts.rounds.forEach((r, i) => {
		const k = first + i;
		const text = replyText(repo, k, r);
		if (k === last)
			fs.writeFileSync(path.join(dir, '06-critic-review.md'), text);
		else if (!(opts.omitArchives ?? []).includes(k))
			fs.writeFileSync(path.join(dir, `06-critic-review-round${k}.md`), text);
	});
	if (opts.ledger !== undefined && opts.ledger !== null)
		fs.writeFileSync(path.join(dir, '06a-findings-ledger.md'), opts.ledger);
	return dir;
}

/** A `## Progress` entry: the copied line plus the recorded label. */
export function recorded(p: string, label?: 'CONVERGING' | 'STALLED'): string {
	return `- ${p}${label ? ` (${label})` : ''}`;
}

/** 06a-findings-ledger.md with a `## Progress` section and extra sections. */
export function ledgerText(progressEntries: string[], sections = ''): string {
	return `# Findings ledger\n\n## Progress\n${progressEntries.join('\n')}\n${sections ? `\n${sections}\n` : ''}`;
}

export interface ScriptResult {
	code: number;
	out: string;
	err: string;
}

export function runScript(
	repo: TraceRepo,
	script: string,
	args: string[],
): ScriptResult {
	const p = Bun.spawnSync({
		cmd: bashCommand(script, ...args),
		cwd: repo.worktree,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: SPAWN_TIMEOUT_MS,
	});
	if (p.exitCode === null)
		throw new Error(
			`${path.basename(script)} was killed (timeout or signal): ${p.stderr.toString()}`,
		);
	return {
		code: p.exitCode,
		out: p.stdout.toString(),
		err: p.stderr.toString(),
	};
}

export function phase(repo: TraceRepo, name: string): ScriptResult {
	return runScript(repo, TRACE_CHECK, ['phase', name, '--slug', 'issue-1']);
}

/** The status line of one rule (OK, FAIL or WARN), or undefined. */
export function ruleLine(out: string, rule: string): string | undefined {
	return out
		.split('\n')
		.find((l) => new RegExp(`^(OK|FAIL|WARN) ${rule}(:|$)`).test(l));
}

/** All status lines (OK/FAIL/WARN), in order. */
export function statusLines(out: string): string[] {
	return out.split('\n').filter((l) => /^(OK|FAIL|WARN) /.test(l));
}

export const LADDER_RULES = [
	'plan-rounds-complete',
	'plan-progress-state',
	'plan-consult-recorded',
	'plan-breaker-grant',
	'plan-consult-approach',
] as const;
