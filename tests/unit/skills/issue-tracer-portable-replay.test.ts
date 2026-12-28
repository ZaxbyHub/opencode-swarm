import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { bashCommand } from '../../helpers/bash';
import { envWithoutGitRedirects } from '../../helpers/hermetic-git-env';
import { safeRmRecursive } from '../../helpers/safe-test-dir';
import { canonicalMkdtemp } from '../../helpers/tmpdir';

type Layout = 'opencode' | 'agents' | 'home-agents';

const slug = 'portable-replay';
const trace = '.agents/issue-traces/' + slug;
const sourceRoot = path.resolve(import.meta.dir, '../../..');
const sourceScripts = path.join(
	sourceRoot,
	'.opencode/skills/issue-tracer/scripts',
);
const roots: string[] = [];
const maxOutputBytes = 64 * 1024;
const childTimeoutMs = 30_000;

afterEach(() => {
	for (const root of roots.splice(0)) safeRmRecursive(root);
});

function fixture(layout: Layout) {
	const root = canonicalMkdtemp('issue-tracer-portable-replay-');
	roots.push(root);
	const home = path.join(root, 'isolated home');
	const homeScripts = path.join(home, '.agents/skills/issue-tracer/scripts');
	const runnerRoots: Record<Layout, string> = {
		opencode: path.join(root, '.opencode/skills/issue-tracer/scripts'),
		agents: path.join(root, '.agents/skills/issue-tracer/scripts'),
		'home-agents': homeScripts,
	};
	const scripts = runnerRoots[layout];

	function write(file: string, body: string) {
		const target = path.join(root, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, body);
	}

	function read(file: string) {
		return fs.readFileSync(path.join(root, file), 'utf8');
	}

	function execute(command: string[]) {
		const [file, ...args] = command;
		const result = spawnSync(file, args, {
			cwd: root,
			env: {
				...envWithoutGitRedirects(),
				HOME: home,
				GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
				GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
			},
			stdio: ['ignore', 'pipe', 'pipe'],
			encoding: 'utf8',
			timeout: childTimeoutMs,
			maxBuffer: maxOutputBytes,
		});
		if (result.error) throw result.error;
		return {
			code: result.status,
			stdout: result.stdout,
			output: result.stdout + result.stderr,
		};
	}

	function git(...args: string[]) {
		const result = execute(['git', ...args]);
		if (result.code !== 0) throw new Error(result.output);
		return result.stdout.trim();
	}

	function run(
		script: string,
		args: string[] = [],
		{ unsetHome = false }: { unsetHome?: boolean } = {},
	) {
		return execute(
			unsetHome
				? bashCommand('-c', 'unset HOME; source "$1"', 'bash', script)
				: bashCommand(script, ...args),
		);
	}

	function installRunner(target = scripts) {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.cpSync(sourceScripts, target, { recursive: true });
	}

	function addLayoutOnlyRunner() {
		if (layout === 'home-agents') installRunner(homeScripts);
		else installRunner();
	}

	function setAcceptanceRows(rows: string[]) {
		write(
			trace + '/02-reproduction.md',
			[
				'## Acceptance checks',
				'| AC | class | check | argv | expect | pre-fix | post-fix | notes |',
				...rows,
				'',
			].join('\n'),
		);
	}

	function checkpoint(id: string, files: string[]) {
		const suffix = id.slice(1);
		const row =
			'| AC' +
			suffix +
			' | DISCRIMINATING | ' +
			id +
			' | bash driver-' +
			id.toLowerCase() +
			'.sh | TRACE_BASE_GAP_' +
			suffix +
			' | RED | - | - |';
		setAcceptanceRows([row]);
		const result = run(path.join(scripts, 'repro-check.sh'), [
			'checkpoint',
			'--slug',
			slug,
			'--base',
			base,
			'--id',
			id,
			'--argv',
			'bash driver-' + id.toLowerCase() + '.sh',
			'--expect',
			'TRACE_BASE_GAP_' + suffix,
			'--',
			...files,
		]);
		expect(result.code, result.output).toBe(0);
	}

	function makeDriver(id: string) {
		const suffix = id.slice(1);
		write(
			'driver-' + id.toLowerCase() + '.sh',
			'if grep -qx base feature.txt; then echo TRACE_BASE_GAP_' +
				suffix +
				'; exit 1; fi\n',
		);
	}

	git('init', '-q', '-b', 'main');
	git('config', 'user.name', 'Issue tracer fixture');
	git('config', 'user.email', 'trace@example.invalid');
	git('config', 'maintenance.auto', 'false');
	git('config', 'core.autocrlf', 'false');
	write('.gitignore', '.agents/issue-traces/\n');
	write('feature.txt', 'base\n');
	git('add', '.gitignore', 'feature.txt');
	git('commit', '-qm', 'fixed fixture base');
	const base = git('rev-parse', 'HEAD');
	write('feature.txt', 'head\n');
	git('add', 'feature.txt');
	git('commit', '-qm', 'fixture head');
	const headTree = git('rev-parse', 'HEAD^{tree}');
	addLayoutOnlyRunner();
	fs.mkdirSync(path.join(root, trace, 'repro'), { recursive: true });

	return {
		root,
		home,
		scripts,
		homeScripts,
		base,
		headTree,
		write,
		read,
		git,
		run,
		installRunner,
		makeDriver,
		setAcceptanceRows,
		checkpoint,
	};
}

test('canonical, repository .agents, and HOME .agents layouts replay their base checks', () => {
	for (const layout of ['opencode', 'agents', 'home-agents'] as const) {
		const f = fixture(layout);
		f.makeDriver('C1');
		f.checkpoint('C1', ['driver-c1.sh']);

		const replay = f.run(path.join(f.root, trace, 'repro/replay-base.sh'));
		expect(replay.code, replay.output).toBe(0);
		expect(f.read(trace + '/repro/C1.base.log')).toContain('TRACE_BASE_GAP_1');
		expect(f.read(trace + '/repro/replay-base.sh')).toContain(
			layout === 'opencode'
				? '# checkpoint-artifacts-format: 2'
				: '# checkpoint-artifacts-format: 3',
		);
	}
}, 120_000);

test('portable replay propagates the first runner verification failure', () => {
	const f = fixture('agents');
	f.makeDriver('C1');
	f.checkpoint('C1', ['driver-c1.sh']);

	f.write(
		'.agents/skills/issue-tracer/scripts/repro-check.sh',
		'printf "vendored: %s\\n" "$1"\nexit 23\n',
	);
	f.write(
		'isolated home/.agents/skills/issue-tracer/scripts/repro-check.sh',
		'echo home-runner-invoked\nexit 24\n',
	);
	f.write(
		'.opencode/skills/issue-tracer/scripts/repro-check.sh',
		'echo canonical-runner-invoked\nexit 25\n',
	);
	const replay = f.run(path.join(f.root, trace, 'repro/replay-base.sh'));
	expect(replay.code, replay.output).toBe(23);
	expect(replay.stdout.trim()).toBe('vendored: verify-generated');

	fs.renameSync(f.scripts, path.join(f.root, 'retired-vendored-runner'));
	const homeReplay = f.run(path.join(f.root, trace, 'repro/replay-base.sh'));
	expect(homeReplay.code, homeReplay.output).toBe(24);
	expect(homeReplay.stdout.trim()).toBe('home-runner-invoked');
}, 60_000);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
	'an unreadable canonical runner selects portable checkpoint format',
	() => {
		const f = fixture('agents');
		const canonical = '.opencode/skills/issue-tracer/scripts/repro-check.sh';
		f.write(canonical, '#!/usr/bin/env bash\nexit 1\n');
		const runner = path.join(f.root, canonical);
		fs.chmodSync(runner, 0);
		try {
			f.makeDriver('C1');
			f.checkpoint('C1', ['driver-c1.sh']);
			expect(f.read(trace + '/repro/checkpoint.manifest')).toContain(
				'checkpoint manifest v3 rows=1',
			);
		} finally {
			fs.chmodSync(runner, 0o600);
		}
	},
	60_000,
);

test('handshake uses the vendored stamp when the canonical stamp is absent', () => {
	const f = fixture('agents');
	const skill = 'skills/issue-tracer/SKILL.md';
	const stamp = (version: string) => `metadata:\n  version: ${version}\n`;
	f.write('.agents/' + skill, stamp('3.2.0'));
	f.write('isolated home/.agents/' + skill, stamp('3.2.0'));
	const script = path.join(f.scripts, 'trace-check.sh');

	const vendored = f.run(script, ['handshake']);
	expect(vendored.code, vendored.output).toBe(0);
	expect(vendored.stdout).toMatch(/^handshake: MATCH .*\.agents\/skills/m);

	f.write('.opencode/' + skill, stamp('3.2.1'));
	const canonical = f.run(script, ['handshake']);
	expect(canonical.code, canonical.output).toBe(0);
	expect(canonical.stdout).toMatch(/^handshake: STALE:.*\.agents\/skills/m);
}, 60_000);

test('v3 output matches across downstream layouts, remains v3 on append, and rejects whole-template swaps', () => {
	const repoAgents = fixture('agents');
	const homeAgents = fixture('home-agents');
	const canonical = fixture('opencode');
	for (const f of [repoAgents, homeAgents, canonical]) {
		f.makeDriver('C1');
		f.checkpoint('C1', ['driver-c1.sh']);
	}
	expect(repoAgents.base).toBe(homeAgents.base);
	expect(homeAgents.base).toBe(canonical.base);

	const v3 = repoAgents.read(trace + '/repro/replay-base.sh');
	const homeV3 = homeAgents.read(trace + '/repro/replay-base.sh');
	const v2 = canonical.read(trace + '/repro/replay-base.sh');
	expect(v3).toContain('# checkpoint-artifacts-format: 3');
	expect(homeV3).toBe(v3);
	expect(v2).toContain('# checkpoint-artifacts-format: 2');

	repoAgents.installRunner(
		path.join(repoAgents.root, '.opencode/skills/issue-tracer/scripts'),
	);
	repoAgents.makeDriver('C2');
	repoAgents.setAcceptanceRows([
		'| AC1 | DISCRIMINATING | C1 | bash driver-c1.sh | TRACE_BASE_GAP_1 | RED | - | - |',
		'| AC2 | DISCRIMINATING | C2 | bash driver-c2.sh | TRACE_BASE_GAP_2 | RED | - | - |',
	]);
	const append = repoAgents.run(
		path.join(repoAgents.scripts, 'repro-check.sh'),
		[
			'checkpoint',
			'--slug',
			slug,
			'--base',
			repoAgents.base,
			'--id',
			'C2',
			'--argv',
			'bash driver-c2.sh',
			'--expect',
			'TRACE_BASE_GAP_2',
			'--',
			'driver-c2.sh',
		],
	);
	expect(append.code, append.output).toBe(0);
	expect(repoAgents.read(trace + '/repro/replay-base.sh')).toContain(
		'# checkpoint-artifacts-format: 3',
	);

	canonical.write(trace + '/repro/replay-base.sh', v3);
	const canonicalCheck = canonical.run(
		path.join(canonical.scripts, 'repro-check.sh'),
		['verify-generated', '--slug', slug],
	);
	expect(canonicalCheck.code).not.toBe(0);
	expect(canonicalCheck.output).toContain(
		'stale generated checkpoint artifact',
	);

	homeAgents.write(trace + '/repro/replay-base.sh', v2);
	const downstreamCheck = homeAgents.run(
		path.join(homeAgents.scripts, 'repro-check.sh'),
		['verify-generated', '--slug', slug],
	);
	expect(downstreamCheck.code).not.toBe(0);
	expect(downstreamCheck.output).toContain(
		'stale generated checkpoint artifact',
	);
}, 120_000);

test('header-only tampering fails anchored verification; HOME-unset replay is explicit', () => {
	const f = fixture('agents');
	f.makeDriver('C1');
	f.checkpoint('C1', ['driver-c1.sh']);
	f.write(
		trace + '/state.md',
		'# Trace State: ' +
			slug +
			'\nprotocol: 3.1.0\ncheckpoint-tree-id: ' +
			f.headTree +
			'\n',
	);
	const anchor = f.run(path.join(f.scripts, 'repro-check.sh'), [
		'anchor',
		'--slug',
		slug,
	]);
	expect(anchor.code, anchor.output).toBe(0);
	const receipt = anchor.stdout.trim();
	expect(receipt).toContain('issue-tracer-checkpoint-v1');

	const repoRunnerWithoutHome = f.run(
		path.join(f.root, trace, 'repro/replay-base.sh'),
		[],
		{ unsetHome: true },
	);
	expect(repoRunnerWithoutHome.code, repoRunnerWithoutHome.output).toBe(0);

	const manifestPath = trace + '/repro/checkpoint.manifest';
	const original = f.read(manifestPath);
	expect(original).toContain('checkpoint manifest v3 rows=1');
	f.write(
		manifestPath,
		original.replace('manifest v3 rows=', 'manifest v2 rows='),
	);
	const tamperedAnchor = f.run(path.join(f.scripts, 'repro-check.sh'), [
		'verify-anchor',
		'--slug',
		slug,
		'--receipt',
		receipt,
	]);
	expect(tamperedAnchor.code).not.toBe(0);
	expect(tamperedAnchor.output).toContain(
		'anchor manifest digest does not match checkpoint manifest',
	);

	fs.renameSync(f.scripts, path.join(f.root, 'moved-runner'));
	const noRunner = f.run(path.join(f.root, trace, 'repro/replay-base.sh'), [], {
		unsetHome: true,
	});
	expect(noRunner.code).not.toBe(0);
	expect(noRunner.output).toContain(
		'issue-tracer replay: no readable repro-check.sh found',
	);
}, 90_000);
