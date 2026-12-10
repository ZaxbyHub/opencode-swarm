/**
 * Single source of truth for the #3648 guard extraction probe source
 * (openspec change handle-read-only-awk-field-extraction).
 *
 * Both probe consumers import this module and write the identical string to
 * their disposable install directory:
 *
 * - scripts/package-smoke.mjs (the CI package smoke)
 * - scripts/repro-3648-host-smoke.mjs (the standalone host-level harness)
 *
 * The probe is byte-identical between the two entry points by construction —
 * there is no second copy to drift. Do not edit the probe source here without
 * running bun run package:smoke and CI=true node scripts/repro-3648-host-smoke.mjs.
 */
export const GUARD_EXTRACTION_PROBE_SOURCE = [
	"import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';",
	"import path from 'node:path';",
	"import plugin from 'opencode-swarm';",
	"const projectDir = path.join(process.cwd(), 'guard-probe-project');",
	"mkdirSync(projectDir, { recursive: true });",
	"const inputFile = path.join(projectDir, 'plan-rows.md');",
	"const inputBytes = '| `alpha` | example |\\nignored\\n';",
	"writeFileSync(inputFile, inputBytes);",
	"const ctx = {",
	"  directory: projectDir,",
	"  project: { id: 'package-smoke', root: projectDir },",
	"  worktree: { directory: projectDir },",
	"  client: { app: {}, config: { get: async () => ({}) } },",
	"  experimental_workspace: { register() {} },",
	"  get serverUrl() { return new URL('http://localhost:4096'); },",
	"  $: undefined,",
	"};",
	"const hooks = await plugin.server(ctx, {});",
	"const materialized = path.join(projectDir, '.swarm', 'bundled-skills', 'swarm-plan', 'SKILL.md');",
	"const deadline = Date.now() + 10_000;",
	"while (!existsSync(materialized) && Date.now() < deadline) {",
	"  await new Promise((r) => setTimeout(r, 25));",
	"}",
	"if (!existsSync(materialized)) throw new Error('plugin init did not settle for the guard probe');",
	"const before = hooks['tool.execute.before'];",
	"if (typeof before !== 'function') throw new Error('tool.execute.before hook missing from installed plugin');",
	"const call = (command) => before({ tool: 'bash', sessionID: 'smoke-guard', callID: 'smoke-call', agent: 'architect' }, { args: { command } });",
	"await call(\"grep '^| ' plan-rows.md\");",
	"console.log('guard probe: supported read-only route ADMITTED');",
	"let denial = '';",
	"try {",
	"  await call(\"printf '%s\\\\n' '| `alpha` | example |' 'ignored' | awk -F '`' '/^\\\\| / {print $2}'\");",
	"} catch (e) {",
	"  denial = e.message;",
	"}",
	"if (!denial.startsWith('BLOCKED: awk [eval] evaluates inline code whose write targets cannot be verified against the declared scope — rejecting for safety.')) throw new Error('guard probe: incident first-sentence denial changed: ' + denial);",
	"if (!denial.includes('use the `grep` or `read` tool')) throw new Error('guard probe: actionable read-only alternative missing: ' + denial);",
	"if (readFileSync(inputFile, 'utf8') !== inputBytes) throw new Error('guard probe: input file mutated');",
	"const entries = readdirSync(projectDir).filter((e) => e !== '.swarm').sort();",
	"if (JSON.stringify(entries) !== JSON.stringify(['plan-rows.md'])) throw new Error('guard probe: unexpected worktree entries: ' + JSON.stringify(entries));",
	"console.log('guard probe: inline awk extraction BLOCKED with the incident sentence and the actionable alternative; input and worktree unchanged');",
	"console.log('installed guard extraction probe OK');",
	"process.exit(0);",
].join('\n');
