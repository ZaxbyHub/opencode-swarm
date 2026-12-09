import { expect } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { canonicalMkdtemp, removeTreeWithRetry } from '../../helpers/tmpdir';

export { bashCommand, canonicalMkdtemp, fs, path };

const CHECK = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/trace-check.sh',
);
export const INIT = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/trace-init.sh',
);
export const REBIND_IDENTITIES = path.resolve(
	process.cwd(),
	'.opencode/skills/issue-tracer/scripts/rebind-identities.sh',
);

const roots: string[] = [];
const unreadableArtifacts: string[] = [];
let cachedWindowsAccount: string | undefined;

export interface TraceFixture {
	repo: string;
	trace: string;
	head: string;
	tree: string;
}

export interface RunResult {
	code: number | null;
	out: string;
	err: string;
}

function restoreArtifactReadable(file: string): void {
	if (process.platform === 'win32') {
		Bun.spawnSync({
			cmd: ['icacls', file, '/remove:d', windowsAccount(path.dirname(file))],
			cwd: path.dirname(file),
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 50_000,
		});
	} else if (fs.existsSync(file)) {
		fs.chmodSync(file, 0o644);
	}
}

export function cleanupFixtures(): void {
	for (const file of unreadableArtifacts.splice(0)) {
		restoreArtifactReadable(file);
	}
	for (const root of roots.splice(0)) removeTreeWithRetry(root);
}

/**
 * Denies read access to `file` for the current account (an icacls deny ACE on
 * Windows, mode 000 elsewhere) and registers it so cleanupFixtures restores it.
 */
export function makeArtifactUnreadable(file: string): void {
	denyArtifactRead(file);
	unreadableArtifacts.push(file);
}

function denyArtifactRead(file: string): void {
	if (process.platform === 'win32') {
		const acl = Bun.spawnSync({
			cmd: [
				'icacls',
				file,
				'/deny',
				`${windowsAccount(path.dirname(file))}:(R)`,
			],
			cwd: path.dirname(file),
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			timeout: 50_000,
		});
		if (acl.exitCode !== 0) throw new Error(acl.stderr.toString());
	} else {
		fs.chmodSync(file, 0);
	}
}

/**
 * Reports whether makeArtifactUnreadable actually blocks reads on this host.
 * It does not for a process that bypasses the deny: the GitHub-hosted
 * windows-latest runner still read the file after the icacls deny ACE
 * (merge-queue runs 47988498131 and 48194662822; the runner account is an
 * administrator, so an access-check bypass is the likely cause), and root
 * ignores mode 000. There the unreadable-artifact state cannot be built,
 * so callers skip rather than assert against a readable file.
 */
export function hostCanMakeArtifactUnreadable(): boolean {
	const dir = canonicalMkdtemp('dispatch-unreadable-probe-');
	const file = path.join(dir, 'probe.md');
	try {
		fs.writeFileSync(file, 'probe\n');
		denyArtifactRead(file);
		try {
			fs.readFileSync(file);
			return false;
		} catch {
			return true;
		}
	} finally {
		restoreArtifactReadable(file);
		removeTreeWithRetry(dir);
	}
}

function windowsAccount(cwd: string): string {
	if (cachedWindowsAccount) return cachedWindowsAccount;
	const username = process.env.USERNAME;
	if (typeof username === 'string' && username.trim()) {
		cachedWindowsAccount = username;
		return cachedWindowsAccount;
	}
	const result = Bun.spawnSync({
		cmd: ['whoami'],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 50_000,
	});
	const account = result.stdout.toString().trim();
	if (result.exitCode === 0 && account) {
		cachedWindowsAccount = account;
		return cachedWindowsAccount;
	}
	throw new Error(
		`Unable to determine Windows account from USERNAME or whoami: ${result.stderr.toString().trim()}`,
	);
}

export function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync({
		cmd: ['git', ...args],
		cwd,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 50_000,
	});
	if (result.exitCode !== 0) {
		throw new Error(
			result.exitedDueToTimeout
				? `git ${args[0]} was killed at the 50 s fixture limit (host load, not a Git error)`
				: `git ${args[0]} exited ${result.exitCode}: ${result.stderr.toString()}`,
		);
	}
	return result.stdout.toString().trim();
}

export function makeTrace(
	protocol: '3.1.0' | '3.0.0' | 'unsupported' | 'missing' = '3.1.0',
	classification: 'VALID' | 'ALREADY_FIXED' = 'VALID',
	options: { phase?: '2.5' | '4.5'; prefix?: string } = {},
): TraceFixture {
	const repo = canonicalMkdtemp(options.prefix ?? 'dispatch-record-');
	roots.push(repo);
	git(repo, 'init', '-q', '-b', 'main');
	git(repo, 'config', 'user.email', 'trace@example.invalid');
	git(repo, 'config', 'user.name', 'Trace');
	fs.writeFileSync(path.join(repo, 'subject.txt'), 'base\n');
	git(repo, 'add', '-A');
	git(repo, 'commit', '-q', '-m', 'base');
	const trace = path.join(repo, '.agents/issue-traces/issue-1');
	fs.mkdirSync(path.join(trace, 'repro'), { recursive: true });
	fs.appendFileSync(
		path.join(repo, '.git/info/exclude'),
		'\n.agents/issue-traces/\n',
	);
	const head = git(repo, 'rev-parse', 'HEAD');
	const tree = git(repo, 'rev-parse', 'HEAD^{tree}');
	const lines = [
		'# Trace State: issue-1',
		...(protocol === 'missing'
			? []
			: [`protocol: ${protocol === 'unsupported' ? '9.9.9' : protocol}`]),
		`phase: ${options.phase ?? '2.5'}`,
		'tier: S',
		`classification: ${classification}`,
		'base-ref: main',
		`base-sha: ${head}`,
		'freshness: synced',
		...(protocol === 'missing'
			? []
			: [
					`phase0-tree-id: ${tree}`,
					`checkpoint-tree-id: ${tree}`,
					'handshake: MATCH',
				]),
		'tools: none',
		'merge: AWAITING_USER_APPROVAL',
		'next-action: test',
		'',
		'## Gates',
		'| gate | verdict | reviewed-commit | tree-id | artifact |',
		'|---|---|---|---|---|',
		`| plan-critic | APPROVE | ${head} | ${tree} | 06-critic-review.md |`,
		`| implementation-review | APPROVE | ${head} | ${tree} | 08b-implementation-review.md |`,
		`| final-critic | APPROVE | ${head} | ${tree} | 09-final-critic.md |`,
		'',
	];
	fs.writeFileSync(path.join(trace, 'state.md'), lines.join('\n'));
	fs.writeFileSync(
		path.join(trace, '01-issue-summary.md'),
		'## Acceptance Criteria\n- [ ] AC1: works\n',
	);
	fs.writeFileSync(
		path.join(trace, '05-fix-plan.md'),
		'## Candidate Fixes\nx\n## Selected Fix\nx\n## Impact Analysis\nx\n## Anticipated Defect-Class Sweep (Phase 4.2)\nx\n',
	);
	fs.writeFileSync(path.join(trace, '07-approved-plan.md'), 'approved\n');
	return { repo, trace, head, tree };
}

export function makeLaterTrace(
	protocol: '3.1.0' | '3.0.0' = '3.1.0',
	classification: 'VALID' | 'ALREADY_FIXED' = 'VALID',
): TraceFixture {
	return makeTrace(protocol, classification, {
		phase: '4.5',
		prefix: 'dispatch-later-gates-',
	});
}

// A gate type that is neither a ZCode default nor on the trace-check deny-list
// (general, general-purpose, explore, Explore): a disclosed substitute passes.
export const FALLBACK_TYPE = 'fallback-gate-agent';

export const HOST_TYPES =
	'gate-types: plan-critic=host-plan-critic implementation-review=host-reviewer final-critic=host-critic';

export function setStateBytes(
	fixture: { trace: string },
	change: (s: string) => string,
): void {
	const file = path.join(fixture.trace, 'state.md');
	fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
}

export function addStateLine(fixture: TraceFixture, line: string): void {
	const file = path.join(fixture.trace, 'state.md');
	const before = fs.readFileSync(file, 'utf8');
	const after = before.replace(
		'next-action: test\n',
		`next-action: test\n${line}\n`,
	);
	if (after === before) throw new Error('state.md has no next-action anchor');
	fs.writeFileSync(file, after);
}

export const dispatch = (type: string, invocation: string) =>
	`dispatch: subagent_type=${type} invocation=${invocation}`;
export const record = dispatch;

// The Phase 3 gate-types binding the orchestrator records in the 06 Reviewed
// section: the current state.md gate-types value verbatim, or `absent`.
export function gateTypesBinding(fixture: { trace: string }): string {
	const state = fs.readFileSync(path.join(fixture.trace, 'state.md'), 'utf8');
	const line = state
		.split(/\r?\n/)
		.find((candidate) => candidate.startsWith('gate-types:'));
	return `gate-types: ${line === undefined ? 'absent' : line.slice('gate-types:'.length).trim()}`;
}

function bindIdentities(fixture: TraceFixture, body: string): string {
	return body
		.replaceAll('a'.repeat(40), fixture.head)
		.replaceAll('b'.repeat(40), fixture.tree);
}

export function planArtifact(
	fixture: TraceFixture,
	type: string,
	invocation: string,
	options: {
		disclosure?: string;
		record?: 'normal' | 'missing' | 'outside' | 'fenced';
		crlf?: boolean;
		noFinalNewline?: boolean;
		// The 06 gate-types binding line; defaults to gateTypesBinding(fixture),
		// and null omits it.
		binding?: string | null;
	} = {},
): string {
	let body = `## Reviewed SHA / diff hash\nreviewed-commit: ${'a'.repeat(40)}\ntree-id: ${'b'.repeat(40)}\n`;
	if (
		options.record !== 'missing' &&
		options.record !== 'outside' &&
		options.record !== 'fenced'
	) {
		body += `${dispatch(type, invocation)}\n`;
	}
	if (options.record === 'fenced') {
		body += `\n\`\`\`text\n${dispatch(type, invocation)}\n\`\`\`\n`;
	}
	const binding =
		options.binding === undefined ? gateTypesBinding(fixture) : options.binding;
	if (binding !== null) body += `${binding}\n`;
	body +=
		'## Round 1\nFirst review\n## Verdict\nAPPROVE\n## Check replay\nchecks replayed\n';
	if (options.disclosure !== undefined) {
		body += `## Delegation failure\n\n\`\`\`text\n${options.disclosure}\n\`\`\`\n`;
	}
	if (options.record === 'outside') body += `${dispatch(type, invocation)}\n`;
	if (options.crlf) body = body.replace(/\n/g, '\r\n');
	if (options.noFinalNewline) body = body.replace(/\n$/, '');
	return bindIdentities(fixture, body);
}

export function writePlan(
	fixture: TraceFixture,
	type: string,
	invocation: string,
	options: Parameters<typeof planArtifact>[3] = {},
): void {
	fs.writeFileSync(
		path.join(fixture.trace, '06-critic-review.md'),
		planArtifact(fixture, type, invocation, options),
	);
}

export function mutatePlan(
	fixture: TraceFixture,
	before: string,
	after: string,
): void {
	const file = path.join(fixture.trace, '06-critic-review.md');
	fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(before, after));
}

export function run(repo: string, ...args: string[]): RunResult {
	const result = Bun.spawnSync({
		cmd: bashCommand(CHECK, ...args),
		cwd: repo,
		env: process.env,
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: 50_000,
	});
	if (result.exitedDueToTimeout) {
		throw new Error(
			`trace-check ${args[0]} was killed at the 50 s fixture limit (host load, not a validator verdict)`,
		);
	}
	return {
		code: result.exitCode,
		out: result.stdout.toString(),
		err: result.stderr.toString(),
	};
}

export function runPhase(repo: string, phase: string): RunResult {
	return run(repo, 'phase', phase, '--slug', 'issue-1');
}

// Exit code and stderr alongside stdout, so an empty-stdout failure is diagnosable.
export function diag(result: RunResult): string {
	return `exit=${result.code} stdout=${JSON.stringify(result.out)} stderr=${JSON.stringify(result.err)}`;
}

export function expectDispatchFailure(result: RunResult, gate: string): void {
	expect(result.code, diag(result)).toBe(1);
	expect(result.out, diag(result)).toContain(`FAIL artifact-dispatch-${gate}`);
}

export function artifact(
	fixture: TraceFixture,
	file: '08b-implementation-review.md' | '09-final-critic.md',
	type: string,
	id: string,
	disclosure?: string,
): string {
	const body =
		file === '08b-implementation-review.md'
			? '## Independently re-run\nchecks\n## Check integrity\nchecks\n## Deferred / Scoped-Out / Unwired\nnone\n'
			: '## Review Freshness\ncurrent\n## Deferred / Scoped-Out / Unwired\nnone\n## Acceptance criteria evidence\nAC1 verified\n';
	const disclosed =
		disclosure === undefined
			? ''
			: `## Delegation failure\n\n\`\`\`text\n${disclosure}\n\`\`\`\n`;
	return `## Reviewed SHA / diff hash\nreviewed-commit: ${fixture.head}\ntree-id: ${fixture.tree}\n${record(type, id)}\n## Verdict\nAPPROVE\n${body}${disclosed}`;
}

export function writePair(
	fixture: TraceFixture,
	options: {
		reviewerType?: string;
		reviewerId?: string;
		reviewerDisclosure?: string;
		criticType?: string;
		criticId?: string;
		criticDisclosure?: string;
	} = {},
): void {
	// Later gates re-check the Phase 3 gate-types binding, so a later-gate
	// fixture records one from the current state.md when no 06 exists yet.
	const plan = path.join(fixture.trace, '06-critic-review.md');
	if (!fs.existsSync(plan)) {
		fs.writeFileSync(
			plan,
			`## Reviewed SHA / diff hash\n${gateTypesBinding(fixture)}\n`,
		);
	}
	fs.writeFileSync(
		path.join(fixture.trace, '08b-implementation-review.md'),
		artifact(
			fixture,
			'08b-implementation-review.md',
			options.reviewerType ?? 'swarm-reviewer',
			options.reviewerId ?? 'review-invocation',
			options.reviewerDisclosure,
		),
	);
	fs.writeFileSync(
		path.join(fixture.trace, '09-final-critic.md'),
		artifact(
			fixture,
			'09-final-critic.md',
			options.criticType ?? 'swarm-critic',
			options.criticId ?? 'critic-invocation',
			options.criticDisclosure,
		),
	);
}

export function phase(fixture: TraceFixture, id: '4.5' | '4.6'): RunResult {
	return run(fixture.repo, 'phase', id, '--slug', 'issue-1');
}

export function releaseReview(fixture: TraceFixture): RunResult {
	return run(fixture.repo, 'release-review', '--slug', 'issue-1');
}

export function expectDispatchRejected(result: RunResult, gate: string): void {
	expect(result.code, diag(result)).toBe(1);
	expect(result.out, diag(result)).toMatch(
		new RegExp(`(?:FAIL artifact-dispatch-${gate}|FAIL dispatch-distinct)`),
	);
}

export function accepted(result: RunResult, rule: string): void {
	expect(result.code, diag(result)).toBe(0);
	expect(result.out, diag(result)).toContain(rule);
}

export function mutateReviewer(
	fixture: TraceFixture,
	change: (body: string) => string,
): void {
	const file = path.join(fixture.trace, '08b-implementation-review.md');
	fs.writeFileSync(file, change(fs.readFileSync(file, 'utf8')));
}

export function discloseReviewer(fixture: TraceFixture): void {
	mutateReviewer(
		fixture,
		(body) =>
			`${body}## Delegation failure\n\n\`\`\`text\nFallback dispatch failed.\n\`\`\`\n`,
	);
}

export function mappedReviewPassed45(): TraceFixture {
	const fixture = makeLaterTrace();
	writePair(fixture);
	const initial = phase(fixture, '4.5');
	accepted(initial, 'OK artifact-dispatch-implementation-review');
	return fixture;
}
