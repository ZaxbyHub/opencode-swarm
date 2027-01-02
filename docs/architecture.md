# OpenCode Swarm Architecture

Failure classification, retry, action-local circuits, scoped model fallback, and Full-Auto supervised recovery are documented in [Invocation failures, retry, and recovery](invocation-failures.md).

## Design Philosophy

OpenCode Swarm is built on a simple premise: **multi-agent systems fail when they're unstructured**.

Most frameworks throw agents at a problem and hope coherence emerges. It doesn't. You get race conditions, conflicting changes, lost context, and code that doesn't work.

Swarm enforces discipline:
- One Architect owns all decisions
- One task per coder delegation; coders run concurrently only for provably non-conflicting scopes (v8 parallel execution, Epic Mode waves), each in an isolated worktree
- Every task gets QA'd before the next starts
- Project state persists in files, not memory

---

## Control Model

```
                    ┌─────────────┐
                    │  ARCHITECT  │
                    │  (control)  │
                    └──────┬──────┘
                           │
        ┌──────────────────┼──────────────────┐
        │                  │                  │
        ▼                  ▼                  ▼
┌───────────────┐  ┌───────────────┐  ┌───────────────┐
│   EXPLORER    │  │     SMEs      │  │   PIPELINE    │
│  (discovery)  │  │  (advisory)   │  │ (execution)   │
└───────────────┘  └───────────────┘  └───────────────┘
                                              │
                                   ┌──────────┴──────────┐
                                   │                     │
                                   ▼                     ▼
                           ┌─────────────┐       ┌─────────────┐
                           │    CODER    │       │     QA      │
                           │ (implement) │       │  (verify)   │
                           └─────────────┘       └─────────────┘
```

### Architect: The Brain
- Owns the plan
- Makes all delegation decisions
- Synthesizes inputs from other agents
- Handles failures and escalations
- Maintains project memory

### Prompt composition accounting (issue #2671)

The architect prompt is composed from the built-in template plus feature
blocks (council, architectural supervision, memory guidance), feature-gated
tool lists, the planning-profile directive, and sentinel substitution
(SWARM_ID, AGENT_PREFIX, project context). Composition is measured against
the published ceiling twice: at factory exit (`createArchitectAgent`) and
after sentinel substitution plus the multi-swarm header in
`src/agents/index.ts` — the point where user-controlled swarm names enter the
prompt. Characters are the authoritative quantity; model tokens are recorded
as a separate estimate (~4 chars/token via `estimateModelTokens`). Tool
descriptions render in the prompt capped at
`ARCHITECT_TOOL_DESCRIPTION_PROMPT_CAP_CHARS` with a visible ellipsis marker
(full descriptions still reach the model through the tools API), and an
over-budget composition emits a bounded `ARCHITECT_PROMPT_BUDGET_EXCEEDED`
advisory while keeping the full prompt — mandatory guidance, including the
General Council feature block and the phase-completion lifecycle gate, is
never silently dropped. Every supported feature combination is pinned under
the ceiling by the matrix regression fixture.

### DEEP_DIVE Protocol (On-Demand Skill)
When the architect receives a `[MODE: DEEP_DIVE ...]` signal, it triggers a high-rigor, read-only codebase audit. This protocol is now implemented as a specialized **Skill**, loaded on-demand to keep the core architect prompt lean and focused.

The protocol executes in the following stages:

1. **Parse Header**: Extracts `scope`, `profile`, `max_explorers`, and other configuration from the signal.
2. **Repo Readiness**: Checks git status and ensures the environment is ready for a deep audit.
3. **Scope Resolution**: Uses `repo_map` and `symbols` to build a detailed SCOPE MAP of the audit boundary.
4. **Explorer Missions (Parallel Waves)**: Dispatches parallel explorer waves to discover patterns, dataflow, and vulnerabilities based on the selected profile.
5. **Normalize Candidates**: Deduplicates and ranks findings by severity (CRITICAL → INFO).
6. **Parallel Reviewers**: Two independent reviewers verify or reject each candidate finding.
7. **Critic Challenge**: For HIGH/CRITICAL findings, sequential critic passes challenge the verdict to eliminate false positives.
8. **Final Report**: Assembles the Wiring Map, Functionality Assessment, and a Verified Findings Table.

This mode is strictly **read-only**: it does NOT mutate source code, delegate to the coder, or call `declare_scope`.

### Repo Graph Ontology

`repo_map` is the shared structural-awareness surface for planning and review.
It persists `.swarm/repo-graph.json` using the same bounded async graph builder
that runs after plugin registration, so on-demand `repo_map action="build"` and
startup graph injection now read/write the same graph schema.
The published package exposes only the root plugin entry and `./package.json`
through `package.json#exports`; the Bun-targeted CLI remains available via
`bin` and is intentionally not exported as a package subpath.

The graph stores imports, exports, inferred file roles, route facts, data
operations, security-related facts, conventions, and ontology findings. Query
actions include:

- `importers`, `dependencies`, `blast_radius`, `localization`, and `key_files`
  for dependency and impact analysis.
- `ontology` for one file's roles, routes, data/security facts, conventions,
  and findings.
- `package_boundaries` for inferred package/layer summaries across the graph.
- `preflight_packet` for a bounded agent packet covering target files,
  ontology facts, findings, and a target-local package-boundary summary.
- `callers` for the files that reference a specific exported symbol (call-site
  granularity) and `dead_exports` for advisory unreferenced-export candidates.
  Both rely on conservative, regex-based usage analysis (TS/JS/Python) recorded
  at graph schema 1.1.0; see `docs/repo-graph-call-graph.md` for scope and
  limitations.
- `context_pack` returns a token-budgeted, symbol-level source slice (definition
  + transitive callers/callees) built on tree-sitter extraction across all **13**
  first-class languages. Schema 1.5.0 adds stable IDs, relationship kind,
  confidence, resolution provenance, and hashed source evidence while retaining
  schema 1.2.0 edge compatibility. See `docs/repo-graph-symbol-graph.md`.
- `graph_health` returns graph freshness plus bounded extraction diagnostics,
  including stale files, symbol-extraction failures, unresolved relative imports,
  oversized files, unsupported files, binary skips, unreadable skips, and
  advisory low-confidence/unresolved SymbolEdge v2 counts. KG-14 (issue #1535)
  adds confidence/resolution histograms, stale composition (changed vs removed
  vs probe truncation), extraction-failure summaries by reason, and
  `exportKinds` coverage.
- KG-14 graph query actions (issue #1535): `symbol_search` finds symbols by
  name with tiered, case-insensitive matching (exact/prefix/substring/subsequence) filterable by
  declaration kind, language, file, and visibility; `symbol_context` returns a
  focused definition-first context (stable symbol id, signature, optional
  source, direct callers/callees) for a symbol id or file+symbol;
  `impact_cone` returns a structured impact cone (symbol-level callers/callees
  by depth with confidence, file-level blast-radius risk, affected tests,
  routes, data/security facts, package boundaries, risk notes); `diff_context`
  maps changed files or a unified diff to changed symbols and per-file impact;
  `graph_explain` explains why a file/symbol/span is graph-relevant with
  definition, symbol-edge provenance evidence, and file-level import reasons.
  All are bounded (`top_n`) and workspace-relative; declaration kinds come from
  the additive schema 1.6.0 `GraphNode.exportKinds` map (older graphs degrade
  with `kind: null` and an explicit warning). See
  `docs/repo-graph-symbol-graph.md`.
- KG-15 change-risk pack actions (issue #1536): `route_trace` returns the full
  risk pack for a route (handler + symbol binding with confidence, depth-1
  services, data operations, auth/validation facts, unguarded-route findings,
  covering tests) from `route_path`/`method`, `file`, or `symbol`;
  `data_trace` returns readers/writers/deleters/configurers for an
  entity/table/config/env key plus touching routes, tests, and risk notes;
  `test_pack` returns tests, fixtures, helpers, covered/uncovered exports, and
  missing-test warnings for a file, files list, symbol, or unified diff (test
  association uses explicit imports plus colocated-name heuristics and never
  executes tests). Packs read the additive schema 1.7.0
  `GraphNode.ontology.links` (HANDLES_ROUTE / READS / WRITES / DELETES /
  VALIDATES / AUTHORIZES / CONFIGURES); older graphs still answer with a
  `linksSupported: false` degradation note, with TESTS / USES_FIXTURE
  associations derived at query time from persisted edges. See
  `docs/repo-graph-symbol-graph.md`.
- KG-16 retrieval routing (issue #1537): `repo_map action="retrieve"`
  classifies natural-language context requests into graph, exact lexical,
  semantic-intent/fuzzy, security, test, or hybrid strategies. It invokes the
  graph packs programmatically, falls back explicitly to bounded literal
  workspace search, explains every action, enforces a context budget, and emits
  content-free routing counters.

The ontology extractor is intentionally conservative. It records detected facts
and "detected missing guard" findings; it does not claim formal security proofs.
Tree-sitter remains the syntax and AST-diff engine, while repo graph startup
continues to use bounded source scanning to preserve plugin-init invariants.

### Signal-Triggered Modes (On-Demand Skills)

`DEEP_DIVE` is one of several **signal-triggered modes**. A `/swarm <command>` handler emits a `[MODE: X ...]` activation signal; the architect recognizes it and loads the matching `### MODE: X` section + skill on demand. This keeps the core prompt lean while supporting deep specialized workflows.

Discovery is deliberate and robust:
- The command-delivery layer detects a `[MODE: ...]` signal and instructs the architect to **enter that mode and load its skill** — it does not present the signal as output to echo.
- A top-priority **SIGNAL-TRIGGERED MODE** rule sits at the head of the architect's MODE-detection ladder: if a `[MODE: X ...]` header is present and a matching `### MODE: X` section exists, the architect enters it immediately, overriding any other routing. Free text after the closing bracket is treated as additional instructions for that mode.

Current signal-triggered modes: `DEEP_DIVE`, `PR_REVIEW`, `PR_FEEDBACK`, `DESIGN_DOCS`, `COUNCIL`, `ISSUE_INGEST` (and the spec-workflow modes `SPECIFY`, `BRAINSTORM`, `CLARIFY-SPEC`).

#### PR_REVIEW Protocol
Current contract: PR review starts with Phase 0A signal ingestion before the explorer lanes run. The architect captures PR comments, review summaries, requested changes, bot findings, CI/check failures, merge conflicts, stale branch state, PR body claims, linked issues, and commit messages in the initial evidence ledger, then validates those signals alongside explorer findings. The workflow stays read-only, writes a handoff artifact under `.swarm/pr-review/<run_id>/`, and stops to ask whether to continue into `/swarm pr-feedback`.
Triggered by `/swarm pr-review`. A read-only, structured review: dirty tracked/untracked preservation -> authoritative full-head verification -> exact detached checkout and bind -> intent reconstruction -> controller-computed depth tier (S/M/L from the bound merge-base diff; uncomputable fails strict to L) -> base explorer wave launched with `dispatch_lanes_async` covering all 6 review dimensions (six singleton lanes at tier L; consolidated `owned_workflow_lanes` partitions at S/M) while the architect continues non-dependent PR inspection -> incremental `collect_lane_results` polling and final join barrier -> an exact 11-row repository-agnostic risk-family ledger (`MATCHED` for applicable surfaces, provenance-free `NOT_TRIGGERED` with concrete absence evidence, and always-`MATCHED` `unclassified-risk`) -> micro dispatch only for the matched set (dedicated lanes at tier L; consolidated sweeps at S/M with per-family attestation) -> independent reviewer confirmation -> critic challenge on HIGH/CRITICAL -> synthesis only after matched coverage closure. Explorers read the checked-out working-tree filesystem, not Git history. The workflow does not mutate source or delegate to the coder. Blocking dispatch and direct Task calls are not provenance-equivalent; if structured lanes cannot close matched coverage, the review is BLOCKED and surfaced to the user rather than degraded.

At the plugin-host boundary, the active PR workflow gate runs after guardrails
and scope guard but before the generic delegation gate. This preserves the
global safety checks while ensuring a direct reviewer Task during `PR_REVIEW`
gets the authoritative structured-dispatch diagnostic before generic
`ACCEPTANCE_FIELD_REQUIRED` validation or delegation/scope/background state
publication. Outside an active workflow, coder and reviewer Task acceptance
rules are unchanged; verified `PR_FEEDBACK` coder Tasks continue through the
normal acceptance and scope preflight.

Dispatch lane joins return bounded previews in `lane_results[].output` and durable full-output refs in `lane_results[].output_ref`. The architect retrieves full artifacts with `retrieve_lane_output` before candidate extraction, JSON response parsing, or reviewer routing. Degraded, incomplete, stale, cancelled, failed, or preview-only lanes are explicit coverage gaps rather than negative evidence.

Base and micro discovery artifacts are validated against the same row and
durable-provenance contract during collection and final coverage accounting.
Malformed completed output is surfaced as a lane failure immediately, and
aggregate coverage diagnostics report the first failed predicate for each
missing lane with bounded expected/actual context and the canonical candidate
or clean-row template. Parser success alone is not coverage success: row
parsing is shared, while the gate additionally verifies batch, session, role,
head, digest, and artifact identity.

#### PR_FEEDBACK Protocol
Current contract: PR feedback ingests all known feedback sources plus any validated handoff artifact from `PR_REVIEW`, preserves prior IDs/provenance, and uses the broader closure statuses `CONFIRMED`, `PARTIAL`, `DISPROVED`, `PRE_EXISTING`, `NEEDS_MORE_EVIDENCE`, and `NEEDS_USER_DECISION`.
Triggered by `/swarm pr-feedback`. Ingests and closes **known** feedback (review threads, requested changes, CI failures, conflicts, pasted notes) rather than discovering new findings. The architect checks out the PR branch, builds a complete feedback ledger, verifies every item against source (CONFIRMED / PARTIAL / DISPROVED / PRE_EXISTING / NEEDS_MORE_EVIDENCE / NEEDS_USER_DECISION), fixes confirmed items plus their tests/docs, and reports a closure ledger for every item. Stage A (structural pre-checks) and Stage B (`reviewer` + `test_engineer`) gates and the reviewer + critic closeout gate are MANDATORY for any change made as part of this process. GitHub review threads are resolved only on explicit user instruction.

### Explorer: The Eyes

Fast codebase scanner and factual mapping agent. Explorer is **strictly observational** — it reports what is observed without judgment, verdict, or directive.

#### Identity Rules
- Explorer **analyzes directly** — does NOT delegate to sub-agents
- Output is under 2000 characters
- Read-only: cannot write, edit, or patch code

#### Analysis Protocol (Phase 2 Hardening)

Explorer systematically reports across four dimensions:

| Dimension | Content |
|-----------|---------|
| **STRUCTURE** | Entry points and call chains (≤3 levels), public API surface (exports with signatures), internal/external dependencies |
| **PATTERNS** | Design patterns (factory, observer, strategy), error handling approach (throw/Result/error callback), state management (global/module/passed), configuration pattern (env/config/hardcoded) |
| **COMPLEXITY INDICATORS** | Structural complexity — cyclomatic complexity, deep nesting, complex control flow, large files (>500 lines), deep inheritance/type hierarchies |
| **RUNTIME/BEHAVIORAL CONCERNS** | Missing error handling paths, platform-specific assumptions (path separators, line endings, OS APIs) |

#### Output Sections (Phase 2)

| Section | When Populated | Example |
|---------|----------------|---------|
| `OBSERVED CHANGES` | INPUT referenced specific files | What changed in those targets |
| `CONSUMERS_AFFECTED` | Integration impact mode | Files importing changed symbols |
| `RELEVANT CONSTRAINTS` | Always | Architectural patterns, error handling coverage, platform assumptions, established conventions |
| `FOLLOW-UP CANDIDATE AREAS` | Always | Observable conditions warranting later review (e.g., "function has 12 parameters — consider splitting") |
| `DOMAINS` | Always | Relevant SME domains (typescript, nodejs, powershell, etc.) |

#### Judgmental Language Removed (Phase 2)

Explorer output uses **observational language only**. The following were removed:
- `VERDICT` → replaced with `COMPATIBILITY SIGNALS` (COMPATIBLE / INCOMPATIBLE / UNCERTAIN)
- `MIGRATION_NEEDED` → replaced with `MIGRATION_SURFACE` (observable call signatures affected)
- `REVIEW NEEDED`, `dead`, `missing` labels → removed
- All directive language → recast as observable conditions

#### Integration Impact Analysis Mode

Activates when delegated with "Integration impact analysis" or INPUT lists contract changes. Uses `diff` + `imports` tools to classify each change as BREAKING or COMPATIBLE and list all affected consumer files.

#### Documentation Discovery Mode

Automatically activates during codebase reality check at plan ingestion. Uses `doc_scan` to build a manifest index of project docs, then `doc_extract` to surface relevant constraints per task using Jaccard bigram similarity scoring.

#### Curator Agents

Curators are four dedicated, read-only agents (`curator_init`, `curator_phase`, `curator_postmortem`, `curator_consolidation`), registered in `ALL_SUBAGENT_NAMES` (`src/config/agent-names.ts`) and built from per-role configs in `src/agents/curator-agent.ts`. They are not Explorer modes and are not dispatched by the architect via `MODE: EXPLORER`; the plugin's curator hooks invoke them at phase boundaries. Their prompts are defined in `src/agents/explorer.ts` (for example, the init prompt opens "You are Explorer in CURATOR_INIT mode"), so they share Explorer's observational persona.

| Agent | Trigger | Purpose |
|-------|---------|---------|
| `curator_init` | Session start | Consolidates prior session knowledge into architect briefing; flags contradictions |
| `curator_phase` | Phase complete | Extends running digest with phase outcomes; observes workflow deviations and knowledge update candidates |
| `curator_postmortem` | Project end | Synthesizes project-end evidence into an improvement agenda; consolidates knowledge and triages pending proposals |
| `curator_consolidation` | Phase boundaries | Distills clusters of episodic memory into durable semantic facts; flags contradictions |

`curator_init` and `curator_phase` use `OBSERVATIONS` (not `KNOWLEDGE_UPDATES`) and report with observational language in the Explorer persona — no directives (`src/agents/explorer.ts`). `curator_consolidation` outputs strict JSON, and `curator_postmortem` has its own output format.

#### Role Boundary Hardening (Phase 3–5)

Explorer's behavioral boundaries were tightened across Phases 3–5 to eliminate residual routing authority and preserve its discovery function.

**Explorer's scope is strictly factual.** Explorer reports what is observed without judgment, verdict, or directive. Explorer does not route tasks, prioritize findings, or declare areas out-of-scope.

**Architect owns all routing decisions.** `DOMAINS` and `FOLLOW-UP CANDIDATE AREAS` are Explorer output fields — they are informational hints for the architect to consider. Explorer does not delegate, dispatch, or determine next steps. Only the architect decides what to act on.

**Reviewer must validate Explorer findings.** Explorer observations are not authoritative. Reviewer and other consumers of Explorer output must independently verify factual claims before using them in decisions or implementations.

**Critic remains a pure challenge layer.** Critic does not map code, scan files, or make routing decisions. Its role is to challenge the architect's plan — not to replace the explorer.

**Speed preservation is a design goal.** Explorer's efficiency is intentional. Lightweight, fast scans serve the architect better than exhaustive analysis that delays routing decisions.

**Explorer output is for architect consumption, not autonomous action.** No agent other than the architect should treat Explorer output as a directive or verdict.

**Test coverage.** Role boundary hardening is validated by `explorer-role-boundary.test.ts` (25 tests) and `explorer-consumer-contract.test.ts` (58 tests). All 182 explorer tests pass. The test suite enforces that Explorer output contains only observational language, that `VERDICT` and `MIGRATION_NEEDED` never appear, and that routing authority is never asserted by Explorer.

**Before and after examples:**

The following judgmental language was systematically removed from Explorer output and replaced with observational language only:

| Removed (judgmental) | Added (observational) |
|-----------------------|------------------------|
| `VERDICT: INCOMPATIBLE — needs rewrite` | `COMPATIBILITY SIGNALS: INCOMPATIBLE — observable call signatures affected: 3` |
| `VERDICT: COMPATIBLE — safe to use` | `COMPATIBILITY SIGNALS: COMPATIBLE — no observable call signature conflicts detected` |
| `REVIEW NEEDED — dead code` | `FOLLOW-UP CANDIDATE AREAS: function has 12 parameters, 8 of which are unused in current call sites` |
| `MIGRATION_NEEDED: X must be rewritten` | `MIGRATION_SURFACE: 5 call sites reference the affected function signature` |
| `REVIEW NEEDED — missing labels` | `FOLLOW-UP CANDIDATE AREAS: 3 exported functions lack doc comments` |

All directive language (must, should, needs, verdict, review needed, dead) was recast as observable conditions. Explorer reports facts; the architect decides what to do with them.

### Designer: The Blueprint
- UI/UX specification agent
- Generates component scaffolds and design tokens before coding begins on UI-heavy tasks
- Runs in MODE: EXECUTE before Coder (Rule 9)

### SME: The Advisor
- Single open-domain expert (any domain: security, ios, rust, kubernetes, etc.)
- Consulted serially, one call per domain
- Guidance cached in context.md
- Read-only (cannot write code)

### Pipeline Agents: The Hands
- Coder: Implements one task at a time by default; for plans with provably file-disjoint task groups, multiple coders execute concurrently in isolated git worktrees (v8 parallel-first execution, #1674). Serial execution is the automatic, gate-enforced fallback whenever the active phase's pending tasks have overlapping or unknown declared scopes. Under Epic Mode, coders run as waves issued by `epic_next_wave`, always in isolated worktrees (see [modes.md — Epic Mode](modes.md#epic-mode-preview)).
- Reviewer: Dual-pass review — general correctness first, then automatic security-only pass for security-sensitive files (OWASP Top 10 categories)
- Test Engineer: Generates verification tests + adversarial tests (attack vectors, boundary violations, injection attempts)
- Gates: Automated `diff`, `imports`, `lint`, and `secretscan` tools verify contracts, dependencies, style, and security before/during review.

### Critic: The Gate
- Reviews architect's plan BEFORE implementation begins
- Returns APPROVED / NEEDS_REVISION / REJECTED
- The read-only `critic_finding_validator` variant checks review findings in a separate fresh context and emits one `CONFIRMED`, `DISPROVED`, or `UNVERIFIED` disposition per stable finding ID
- Read-only (cannot write code)

### Docs: The Scribe
- Documentation synthesizer
- Automatically updates READMEs, API docs, and guides based on implementation changes
- Runs in Phase 6 as part of project wrap-up
- **`docs_design` role variant** (opt-in via `design_docs.enabled`, issue #1080): the same agent in a design-doc-author role. Generates/syncs language-agnostic design docs (`domain.md`, `technical-spec.md`, `behavior-spec.md`, `reference/*`) for the project under build via `/swarm design-docs` (`MODE: DESIGN_DOCS`). A deterministic, fail-open per-phase drift check (`src/hooks/design-doc-drift.ts`) writes `.swarm/doc-drift-phase-N.json` and advises a sync when docs fall behind code/spec.

---

## Execution Flow

### Phase 0: Initialize or Resume

```
Is .swarm/plan.md present?
├── YES → Read plan.md and context.md
│         Find current phase and task
│         Resume execution
│
└── NO  → New project
          Proceed to Phase 1
```

### Phase 1: Clarify

```
Is the user request clear?
├── YES → Proceed to Phase 2
│
└── NO  → Run clarification funnel:
          1. Inventory all uncertainties (no cap)
          2. Classify each (self_resolved / critic_resolved /
             research_needed / user_decision / deferred_nonblocking)
          3. Consult critic_sounding_board
          4. Surface only surviving decisions as packet
          Then proceed
```

### Phase 2: Discover

```
@explorer analyzes codebase
    │
    ├── Project structure
    ├── Languages and frameworks
    ├── Key files
    ├── Patterns observed
    └── Relevant SME domains
```

### Phase 3: Consult SMEs

```
For each relevant domain:
    │
    ├── Check context.md for cached guidance
    │   └── If cached → Skip this SME
    │
    └── If not cached:
        ├── Delegate to @sme with DOMAIN: [domain]
        ├── Wait for response
        └── Cache guidance in context.md
```

### Phase 4: Plan

```
Create/Update .swarm/plan.md:
    │
    ├── Project overview
    ├── Phases (logical groupings)
    │   └── Tasks (atomic units of work)
    │       ├── Dependencies
    │       ├── Acceptance criteria
    │       └── Complexity estimate
    │
    └── Status tracking
```

### Phase 4.5: Critic Gate

```
MODE: CRITIC-GATE

@critic reviews plan
    │
    ├── APPROVED → Proceed to MODE: EXECUTE
    ├── NEEDS_REVISION → Revise plan, resubmit (max 2 cycles)
    └── REJECTED → Escalate to user
```

### MODE: EXECUTE

The pipeline below is the full Stage A + Stage B sequence. It is not run in full for every task: the architect prompt (`src/agents/architect.ts`, "TIERED QA GATE") classifies each task into one tier by files changed (multi-tier uses the highest; a reviewer-flagged risk escalates, never downgrades) and runs the tier's subset.

| Tier | Match | Pipeline |
|------|-------|----------|
| 0 - Metadata | `plan.json`, `plan.md`, `context.md`, `.swarm/evidence/*`, status updates | lint + diff only. No agent, no Stage B |
| 1 - Documentation | `*.md` outside `.swarm/`, comment-only, prompt text, README, CHANGELOG | Stage A, then Stage B = reviewer x1. No security pass, test_engineer, or adversarial pass |
| 2 - Standard code | `src/` files not in Tier 3, tests, config, `package.json` | Full Stage A, then Stage B = reviewer x1 + test_engineer x1 (verification) |
| 3 - Critical | `architect*.ts`, `delegation*.ts`, `guardrails*.ts`, `adversarial*.ts`, `sanitiz*.ts`, `auth*`, `permission*`, `crypto*`, `secret*`, security files | Full Stage A, then Stage B = reviewer x2 + test_engineer x2 |

**Stage A** (automated tool gates, sequential: diff, syntax_check, placeholder_scan, imports, lint, build_check, pre_check_batch) and **Stage B** (agent review gates) are distinct. The architect is instructed to dispatch the reviewer and test_engineer together so Stage B runs in parallel; the runtime barrier is order-independent and advances the task to `tests_run` only when both have completed (`src/hooks/delegation-gate.ts`, Stage B parallel path ~7188-7203). When `council_mode` is enabled, Stage B is replaced by the council verdict path.

**What the prompt instructs vs what the runtime enforces.** The tier classification itself is prompt-level guidance (misclassification is reported as `GATE_DELEGATION_BYPASS` by the prompt, not computed by code). The runtime enforces the per-task `required_gates` recorded in task evidence (`.swarm/evidence/{taskId}`) and the task workflow state: on the standard Stage B path, `update_task_status` with `completed` is accepted only when the required gates' durable evidence is complete AND the durable workflow state recorded in the task evidence is `tests_run` or `complete` (or the derived read-only-no-mutation gate applies), with no contradictory signals and (except on the read-only-no-mutation path) a valid review route receipt (`durable_evidence_complete`). In-memory session state can neither satisfy nor poison this gate; it is refused otherwise (`src/tools/update-task-status.ts` ~458-738). That reviewer gate is skipped in three cases: council mode (an approving, quorate council verdict at `pre_check_passed` is accepted instead), a QA-exempt phase whose `required_agents` omits `reviewer` (recorded as `forcedCompletion`), and `external_git` tasks, which complete through attestation.

```
For each task in current phase (steps below show the superset across Tier 2/3; the adversarial test_engineer step is Tier 3 only and also depends on `adversarial_testing.enabled`/`scope` (default scope `all`; `security-only` runs it only for security-sensitive work), and only the reviewer and test_engineer dispatches are Stage B):
    │
    ├── Check dependencies complete
    │   └── If blocked → Skip, mark [BLOCKED]
    │
    ├── 5a. @coder implements (ONE task only)
    │       (Epic Mode: epic_next_wave issues a wave; one coder Task per task id, dispatched together, and steps 5b onward run per task)
    │       └── → REQUIRED: Print task start confirmation
    │
    ├── 5b. diff + imports tools analyze changes + semantic diff injection
    │       ├── Detect contract changes (exports, interfaces, types)
    │       ├── Track import dependencies across files
    │       ├── system-enhancer injects AST-based semantic diff summary into reviewer context
    │       │   - Computes AST diffs for changed files (up to 10, from `declaredCoderScope`)
    │       │   - Enriches with blast radius (consumers count from repo graph)
    │       │   - Generates risk-ranked markdown for reviewer prioritization
    │       │   - Fully error-resilient: never throws, returns null on failure
    │       └── → REQUIRED: Print change summary
    │
    ├── 5c. syntax_check validates code syntax (v6.9.0)
    │       ├── Tree-sitter parse validation for 20 languages
    │       ├── Catches syntax errors before review
    │       └── → REQUIRED: Print syntax status
    │
    ├── 5d. placeholder_scan detects incomplete code (v6.9.0)
    │       ├── Scans for TODO/FIXME comments
    │       ├── Detects placeholder text and stub implementations
    │       └── → REQUIRED: Print placeholder scan results
    │
    ├── 5e. lint fix → lint:check (auto-fix then verify)
    │       ├── Run `lint` tool with fix mode, then check mode
    │       └── → REQUIRED: Print lint status
    │
    ├── 5f. imports audit analyzes dependencies (AST-based)
    │       ├── Track import dependencies across files
    │       └── → REQUIRED: Print import analysis
    │
    ├── 5g. build_check verifies compilation (v6.9.0)
    │       ├── Runs repo-native build/typecheck commands
    │       ├── Validates code compiles correctly
    │       └── → REQUIRED: Print build status
    │
    ├── 5h. pre_check_batch runs parallel verification (v6.10.0)
    │       ├── Runs 4 tools in parallel with p-limit (max 4 concurrent):
    │       │   ├── lint:check (code quality verification - informational, does not block gates_passed)
    │       │   ├── secretscan (secret detection - hard gate)
    │       │   ├── sast_scan (security analysis - hard gate)
    │       │   └── quality_budget (maintainability metrics)
    │       ├── Returns unified result with gates_passed boolean
    │       ├── If gates_passed === false → Return to coder with specific failures
    │       └── → REQUIRED: Print gates_passed status

    ├── 5i. @reviewer reviews (correctness, edge-cases, performance)
    │       ├── APPROVED → Continue
    │       └── REJECTED → Retry from 5a (up to `qa_retry_limit` rounds, default 3, range 1-10; on reaching the limit the architect consults the critic, replans or simplifies once, then escalates)
    │       └── → REQUIRED: Print approval decision
    │
    ├── 5j. @reviewer security-only pass (if file matches security globs
    │       or coder output contains security keywords)
    │       ├── Security globs: auth, crypto, session, token, middleware, api, security
    │       ├── Uses OWASP Top 10 2021 categories
    │       └── → REQUIRED: Print security approval
    │
    ├── 5k. @test_engineer generates AND runs verification tests
    │       ├── PASS → Continue
    │       └── FAIL → Send failures to @coder, retry from 5a with RETRY protocol
    │       └── → REQUIRED: Print test results
    │
├── 5l. @test_engineer adversarial testing pass
│ ├── Attack vectors, boundary violations, injection attempts
│ ├── PASS → Continue
│ └── FAIL → Send failures to @coder, retry from 5a with RETRY protocol
│ └── → REQUIRED: Print adversarial test results
│
├── 5m. architect regression sweep (scope:"graph")
│ ├── Runs test_runner with scope:"graph" to find cross-task test regressions
│ ├── If no related tests beyond task scope → SKIP. Print "regression-sweep: SKIPPED — no related tests beyond task scope"
│ ├── If additional tests pass → PASS. Print "regression-sweep: PASS [N additional tests, M files]"
│ ├── If additional tests FAIL → return to coder: "REGRESSION DETECTED: Your changes broke [N] tests in [test files]"
│ └── → REQUIRED: Print regression-sweep result
│
├── 5n. ⛔ HARD STOP: Pre-commit checklist (v6.11.0)
    │       ├── [ ] All QA gates passed (lint:check, secretscan, sast_scan)
    │       ├── [ ] Reviewer approval documented
    │       ├── [ ] Tests pass with evidence
    │       └── [ ] No security findings
    │       └── → REQUIRED: Print checklist completion
    │       **No override. A commit without completed QA gate is a workflow violation.**
    │
    └── 5o. TASK COMPLETION CHECKLIST (v6.11.0)
            ├── Evidence written to .swarm/evidence/{taskId}/
            ├── update_task_status called with status='completed' (advances state machine to 'complete')
            └── → REQUIRED: Print completion confirmation
```

### MODE: PHASE-WRAP

```
All tasks in phase done
│
├── 1. @explorer - Rescan codebase after changes
├── 2. @docs - Update documentation for all changes in this phase
├── 3. Update context.md with learnings and decisions
├── 4. Write retrospective evidence via write_retro tool
├── 4.5. Run evidence_check to verify all completed tasks have required evidence
├── 5. Run sbom_generate with scope='changed' for dependency snapshot
├── 5.5. Defense-in-depth drift check: Delegate to @critic_drift_verifier BEFORE phase_complete
│ - Returns early feedback on plan drift
│ - Architect calls `write_drift_evidence(phase, verdict, summary)` tool after critic_drift_verifier returns
│ - Writes drift verification evidence to .swarm/evidence/{phase}/drift-verifier.json
│ - Verdict automatically normalized: APPROVED → approved, NEEDS_REVISION → rejected
│ - Skip this step if no effective spec exists (determined via `/swarm sdd status` or `readEffectiveSpecSync` — native .swarm/spec.md, OpenSpec openspec/, or Spec-Kit .specify/)
├── 5.6. Verify mandatory gate evidence exists:
│         - .swarm/evidence/{phase}/drift-verifier.json (written by @critic_drift_verifier)
│         - .swarm/evidence/{phase}/hallucination-guard.json (if hallucination_guard enabled; written by write_hallucination_evidence)
│         - .swarm/evidence/{phase}/mutation-gate.json (if mutation_test enabled; written by write_mutation_evidence after generate_mutants + mutation_test)
│         - .swarm/evidence/{phase}/phase-council.json (if phase_council enabled; written by submit_phase_council_verdicts)
│         - .swarm/evidence/{phase}/architecture-supervisor.json (if architectural_supervision enabled; written by write_architecture_supervisor_evidence)
│         - .swarm/evidence/{phase}/auto-review.json (written by run_phase_review when auto_review phase/plan review is enabled)
│         - .swarm/evidence/final-council.json (if final_council enabled; written by write_final_council_evidence, last phase only)
│         - .swarm/evidence/{phase}/epic-phase-review.json (only while an epic is open; written by epic_phase_review)
│         If either missing: run the missing gate first
│         Note: completion-verify (Gate 1) needs no evidence file; phase_complete runs it in-process and does not write completion-verify.json
│         Note: Gates 1–5 and the todo gate bypassed in turbo mode; architecture-supervisor, explicit auto-review gate mode, and final-council are never bypassed
├── 6. Call phase_complete (enforces its gates automatically; Epic phase readiness only while an epic is open)
│         - Gate 1: completion-verify — deterministic identifier check in source files
│         - Gate 2: drift verifier evidence — reads drift-verifier.json for approved verdict
│         - Gate 3: hallucination guard — reads hallucination-guard.json for approved verdict (if enabled)
│         - Gate 4: mutation gate — reads mutation-gate.json for pass/warn/fail verdict (if enabled)
│         - Gate 5: phase council — reads phase-council.json for approved verdict (if phase_council enabled)
│         - Todo gate: checks each task's recorded high-priority TODO count against todo_gate.max_high_priority (blocks when exceeded and todo_gate.block_on_threshold is true; otherwise warns)
│         - Gate 5b: architecture supervisor — reads architecture-supervisor.json (only when enabled AND mode is `gate`; never turbo-bypassed)
│         - Full-Auto approval — requires oversight evidence when a Full-Auto v2 run is active (never turbo-bypassed)
│         - Lean Turbo readiness — phase reviewer/critic/integrated-diff evidence while Lean Turbo is active (never turbo-bypassed)
│         - Final review: verifies complete content-addressed auto-review evidence (gate mode only, never turbo-bypassed)
│         - Gate 6: final council — reads final-council.json for approved verdict (if final_council enabled, last phase only, never turbo-bypassed)
│         - Epic phase readiness — reads epic-phase-review.json for APPROVED reviewer + critic (only while an epic is open; Epic keeps Turbo off)
│         - Gates 1–5 and the todo gate bypassed when turbo mode is active; Gate 5b, final-review gate mode, and Gate 6 are never bypassed
└── 7. Ask user: "Ready for Phase [N+1]?"
```

### Phase Completion Gates

The `phase_complete` tool enforces the gates below before marking a phase complete (`epic_phase_readiness` applies only while an epic is open). Gates 1–5 (phase council is Gate 5) and the todo gate are turbo-bypassed; architecture supervisor, explicit auto-review gate mode, final council and Epic phase readiness are never turbo-bypassed (Epic keeps Turbo off).

Every invocation first returns a versioned structured gate report containing every applicable pass, block, error, and not-applicable result in deterministic order. Gate checks are read-only and individually bounded. A phase transition is committed only after the complete report passes, the evidence/config/plan snapshot remains byte-identical under the plan lock, and the same preflight report is reproduced. A blocker never dispatches a model or performs a partial phase transition. Recovery actions are typed and name registered tools such as `run_phase_review`, `repair_gate_evidence`, and `repair_knowledge_receipt_ledger`.

| Gate | Purpose | Blocking Reason | Turbo Bypass |
|------|---------|-----------------|--------------|
| `completion-verify` | Deterministic check that plan task identifiers exist in source files | `COMPLETION_INCOMPLETE` — zero identifiers found in target files | Yes |
| `drift-verifier` | Evidence-based check that `critic_drift_verifier` approved the implementation | `DRIFT_VERIFICATION_MISSING` or `DRIFT_VERIFICATION_REJECTED` | Yes |
| `hallucination-guard` | Evidence-based check that `critic_hallucination_verifier` approved plan/implementation claims | `HALLUCINATION_VERIFICATION_MISSING` or `HALLUCINATION_VERIFICATION_REJECTED` | Yes |
| `mutation-test` | Evidence-based check that mutation tests achieved a passing kill rate | `MUTATION_GATE_MISSING` or `MUTATION_GATE_FAIL` | Yes |
| `phase-council` | Evidence-based check that `submit_phase_council_verdicts` ran and approved (if `phase_council` enabled) | `PHASE_COUNCIL_REQUIRED` — no approved phase-council evidence | Yes |
| `todo-gate` | Evidence-based check of each task's recorded high-priority TODO count against `todo_gate.max_high_priority` (blocks only when `todo_gate.block_on_threshold` is true; passes when no task has TODO evidence) | `TODO_GATE_THRESHOLD_EXCEEDED` | Yes |
| `architecture-supervisor` (5b) | Evidence-based check that `critic_architecture_supervisor` approved cross-task coherence. Applies only when `architectural_supervision.enabled` is true AND `architectural_supervision.mode` is `gate` | `ARCHITECTURE_SUPERVISION_BLOCKED` | **No** |
| `final-review` | Evidence-only check that the phase body persisted complete, current structured review and independent validation evidence | `FINAL_REVIEW_*` — missing/stale/incomplete evidence or confirmed anchored HIGH/CRITICAL findings | **No in gate mode** |
| `final-council` (Gate 6) | Evidence-based check that `write_final_council_evidence` approved project completion | `FINAL_COUNCIL_REQUIRED` — no approved final-council evidence | **No** |
| `full_auto_approval` | Full-Auto v2 only: when a Full-Auto run is active for the session, `.swarm/evidence/{phase}/` must contain approving oversight evidence (fail-closed unless `full_auto.fail_closed` is false); passes trivially when no run is active (`src/full-auto/phase-approval.ts`) | `FULL_AUTO_APPROVAL_REQUIRED` (recovery: dispatch `critic_oversight` at the phase boundary) | **No** (not part of the turbo-bypassed standard set) |
| `lean_turbo_readiness` | Applies only while Lean Turbo is active and no epic is open: `verifyLeanTurboPhaseReady` checks the phase reviewer/critic and (by default) integrated-diff evidence per `turbo.lean.*` | `LEAN_TURBO_PHASE_NOT_READY` (opt-out: `turbo.lean.integrated_diff_required: false`) | **No** |
| `epic_phase_readiness` | Epic Mode only (present while an epic is open): `epic_phase_review` recorded an APPROVED phase reviewer, then an APPROVED phase critic, bound to the current plan and phase evidence | `EPIC_PHASE_REVIEW_MISSING`, `EPIC_PHASE_REVIEWER_NOT_APPROVED`, `EPIC_PHASE_CRITIC_NOT_APPROVED`, `EPIC_PHASE_REVIEW_STALE`, … | **No** (Epic keeps Turbo off) |

The preflight report also contains structural checks that are not listed in the table above: `critical_directives` (knowledge-enabled only), `retrospective`, `required_agents`, and `snapshot_identity` (the byte-identical snapshot check under the plan lock). See `src/tools/phase-complete.ts` for each check's reason codes.

**Gate 1: Completion Verify**
- Parses plan task descriptions for identifiers (backtick, camelCase, PascalCase, config keys)
- Scans target source files for matches
- Blocks if zero identifiers found in any task's target files
- Non-blocking on errors — treats as warning and continues

**Gate 2: Drift Verifier Evidence**
- Reads `.swarm/evidence/{phase}/drift-verifier.json`
- Checks for entry with `type` containing 'drift' and `verdict` of 'approved'
- Blocks if evidence missing or verdict is 'rejected'
- Defense-in-depth: architect should delegate to `@critic_drift_verifier` BEFORE calling `phase_complete` for early feedback
- Uses `write_drift_evidence` tool to persist verification results (verdict is normalized automatically)

**Gate 3: Hallucination Guard (optional)**
- Only enforced when `hallucination_guard: true` in the QA gate profile
- Reads `.swarm/evidence/{phase}/hallucination-guard.json`
- Checks for entry with `type` containing 'hallucination' and `verdict` of 'approved'
- Blocks if evidence missing or verdict is 'rejected'
- Architect should delegate to `@critic_hallucination_verifier` and call `write_hallucination_evidence` before `phase_complete`
- Enabled via `set_qa_gates` tool with `hallucination_guard: true`

**Gate 4: Mutation Gate (optional)**
- Only enforced when `mutation_test: true` in the QA gate profile (default: OFF)
- Reads `.swarm/evidence/{phase}/mutation-gate.json`
- Checks for entry with `type` of 'mutation-gate' and verdict of 'pass', 'warn', or 'skip'
- **Blocks** if verdict is 'fail' — resolve surviving mutants or lower threshold before continuing
- **Warns** (proceeds) if verdict is 'warn'
- **Allows** if verdict is 'pass' or 'skip'
- Architect workflow: call `generate_mutants` to create patches, pipe patches to `mutation_test` tool, then call `write_mutation_evidence` with verdict and kill rate metrics before `phase_complete`
- Enabled via `set_qa_gates` tool with `mutation_test: true`
- **Expensive**: requires one LLM call per mutation phase due to LLM-based patch generation; OFF by default to avoid cost on all projects

**Turbo Mode Behavior:**
When `hasActiveTurboMode()` returns true, Gates 1–5 (completion-verify, drift-verifier, hallucination-guard, mutation-test, phase-council) and the todo gate are automatically bypassed. The `phase_complete` tool logs a warning and proceeds without enforcement. Gate 5b (architecture supervisor), auto-review in explicit `gate` mode, and Gate 6 (final council) are **never** turbo-bypassed. Lean Turbo's own reviewer owns advisory phase review, so the generic advisory pass is skipped to avoid duplicate model calls.

### Independent Auto-Review Engine

The automatic task, phase, plan, Lean, and `/swarm review` paths share one set of runtime primitives instead of maintaining separate model-session and diff implementations:

1. `src/evaluation/ephemeral-agent-dispatcher.ts` owns the bounded session lifecycle: instance-local client injection, fresh parent-bound session, replacement system prompt, false-only read-only tool map, prompt/response byte caps, timeout/abort handling, cost extraction, and awaited best-effort cleanup.
2. `src/review/diff-source.ts` owns canonical scope construction. Default/base scopes compute the merge base and include current tracked plus safe untracked text; exact ranges are committed-only; working-tree scope compares `HEAD` with tracked plus safe untracked text. Every Git child is non-interactive, bounded, killable, and rooted explicitly.
3. `src/review/engine.ts` owns the shared policy pipeline: reviewer fallback dispatch, tolerant structured parsing, stable finding IDs and deduplication, current-side hunk anchoring, confidence demotion, batched independent validation, receipts/evidence, telemetry/cost accounting, and advisory/gate disposition.
4. `run_phase_review` owns phase/plan model dispatch and persists `.swarm/evidence/<phase>/auto-review.json`. `phase_complete` and `final-review-gate.ts` never invoke a review model; they only verify a complete version-2 manifest, exact selector, policy, plan requirements, file identities, canonical content hashes, structured output, validation, required receipt, and confirmed-finding policy. Unrelated `HEAD` movement does not invalidate byte-identical scope, while any reviewed-byte, file-set, selector, policy, or plan-requirement change does. Clean-scope evidence is valid without a finding receipt.

### PR-review verdict retry budget disclosure (#3397 RC-20)

Reviewer/critic verdict-lane settlement (`src/pr-review/verdict-settlement.ts`) admits an unclaimed item only when EVERY owner is typed-dead or a consumed-completed attempt, at least one owner is typed-dead, AND the per-item retry budget is exhausted: an item's attempt count is the number of distinct window batches whose lanes declared it, and exhaustion requires `1 + PR_REVIEW_VERDICT_RETRY_BUDGET` attempts (budget 2, so 3). The operator-facing disclosure surfaces are the per-item `attemptsUsed` / `attemptsRequired` / `remaining` fields projected by `pr_workflow_status` (`src/tools/pr-workflow-status.ts`, exposed as the phase-labeled `verdictAttempts` list) and the per-item attempts sentence in the settlement BLOCKED text. Classless terminals (including host-aborted lanes, which are never typed) block typed-dead admission even after budget exhaustion by design — the budget arm never admits on class evidence alone.

### Evidence repair and re-evaluation

- `repair_gate_evidence` is architect-only. It operates on an exact task, preserves readable recoverable bytes in bounded immutable quarantine metadata, and installs a fresh fail-closed generation from a clean durable task-requirements receipt. A new corrupt or legacy artifact without a receipt is refused without changing evidence or session state because its requirements cannot be reconstructed safely. Legacy recovery without a receipt is restricted to the exact sentinel-only, gate-proof-free, idle reset shape emitted by the historical repair flow, including a valid source digest and an optional source generation older than the reset; mixed or otherwise ambiguous marker artifacts fail closed. Receipt-backed marker evidence also recovers through this tool: every surviving real gate is preserved, the marker and stale proofs are removed, requirements remain unknown, and completion stays blocked until coder settlement records a fresh accepted mutation followed by fresh Stage A and Stage B. If accepted-mutation evidence is already clean but receipt publication was interrupted, repair refuses to demote it; PREPARED/COMMITTED coder-settlement replay idempotently restores the exact hash-linked receipt before reporting settlement success. Unreadable and oversized originals are never overwritten. Task-gate evidence may carry an optional `planId` / `planIdentityHash` stamp naming the plan it was earned under; an absent stamp means unknown and keeps the refusal behaviour above, while otherwise-valid evidence stamped for a *different* plan than the current `.swarm/plan.json` may be rebuilt, and the rebuilt record is stamped with the current plan identity.
- `repair_knowledge_receipt_ledger` is architect-only. Its default operation repairs the whole journal. It takes one phase (same label or same phase number) and the exact calling session, and after damage it can also block other phases and sessions. `operation: backfill_phase_id` adds the phase number to live receipts of the whole ledger and needs no re-evaluation. Repair of a readable journal rebuilds its derived snapshot and, above 3 MiB, also moves history to the archive files without losing a receipt. Repair of a corrupt journal needs the phase number, for example `2` or `Phase 2`; only a readable journal also accepts the exact label (up to 256 characters) of an older block without a number. A corrupt journal of up to 128 MiB is captured byte for byte in its own quarantine file, only the hash-validated prefix is salvaged, and an authoritative uncertainty record blocks that phase/session until a fresh displayed-membership or empty-retrieval commit proves re-evaluation. That commit may use the space above the new-receipt limit, once for each repair. The repair also blocks each other phase and session whose open critical directives, or older repair block, were in dropped lines with a valid hash of their own. A dropped receipt whose violation has no later `applied` is written into the new journal with its original answer, so an older `applied` cannot close the phase. What a line held that is unreadable or has no valid hash of its own stays unknown and blocks nobody. Dropped open critical directives without a phase number are only reported. If one repair needs more than 5,000 such blocks, it refuses and changes nothing; only a restored backup helps then, without the receipts recorded after it. Until the recall ends a block, the knowledge application gate in `enforce` mode also refuses the high-risk tools of that session in every phase, but never this tool or `knowledge_recall` because of the block. Callers that need only existing rows, such as the injector cache and the recording of answers, ignore blocks (`ignore_repair_blocks`); gates never do. `operation: release_ended_session` ends the block of a session without activity for 7 days and keeps the reason in the journal. A missing or damaged archive file is refused by name and nothing is changed. When gate rows fill the journal, the result names the session and phase to close, or says that no supported step exists.
- `record_directive_override` records explicit architect authorization separately from `phase_complete`; it cannot make missing, corrupt, or uncertain authority pass.
- `write_retro` requires the caller to state `verdict: pass | fail`. A syntactically valid retrospective with `fail` remains a phase blocker; the runtime never pre-fills a passing verdict.

Advisory mode injects ranked findings and continues. Gate mode fails closed on missing, stale, truncated, malformed, or unpersisted evidence and blocks only on independently `CONFIRMED`, diff-anchored, effective HIGH/CRITICAL findings. `DISPROVED`, `UNVERIFIED`, unanchored, out-of-scope, and below-threshold findings remain visible evidence but are non-blocking.

---

## MODE Labels (v6.11)

### Plan Cursor (v6.13)

The `plan_cursor` config enables a compact representation of the project plan that is injected into the LLM context, keeping the total token count under a configurable limit.

```json
{
  "plan_cursor": {
    "enabled": true,
    "max_tokens": 1500,
    "lookahead_tasks": 2
  }
}
```

- **enabled** – When `true` (default) Swarm injects a plan cursor instead of the full `plan.md`.
- **max_tokens** – Upper bound on tokens emitted for the cursor (default 1500). The cursor includes the current phase summary, the full current task, and up to `lookahead_tasks` upcoming tasks. Earlier phases are reduced to one‑line summaries.
- **lookahead_tasks** – Number of future tasks to include in full detail (default 2). Set to `0` to show only the current task.

All three controls are honored on both context‑injection paths (the default
injection path and the opt‑in `context_budget.scoring` ranking path) and in the
context‑budget report's token accounting, through one shared resolver
(`resolvePlanCursorControls`, src/hooks/extractors.ts — issue #2580).
Disabling (`"enabled": false`) suppresses the cursor block; the remaining
injections are unchanged — on the default path that is the phase header line,
and on the scoring path the phase and current‑task context candidates. The
full plan text is never injected in its place. When the cursor exceeds
`max_tokens` and the compact rebuild kicks in, lookahead is reduced to one
task and earlier phases collapse to one‑line summaries. A phase marked
`[BLOCKED]` is surfaced as a one‑line `## Phase N [BLOCKED]` summary in both
renders (issue #2841); its summary is reserved ahead of generic budget
truncation, so it is never silently dropped within the configured `max_tokens`
(only when even the summary cannot fit the bound does the bound win, as for
every section).

### Tool Output Truncation (v6.13)

Controls the size of tool outputs sent back to the LLM.

```json
{
  "tool_output": {
    "truncation_enabled": true,
    "max_lines": 150,
    "per_tool": {
      "diff": 200,
      "symbols": 100,
      "search": 200,
      "batch_symbols": 150,
      "suggest_patch": 50
    }
  }
}
```

- **truncation_enabled** – Global switch (default true).
- **max_lines** – Default line limit for any tool output.
- **per_tool** – Overrides `max_lines` for specific tools (it changes the limit; it does not by itself add a tool to the truncated set, and `suggest_patch` is not in the default truncated set). `suggest_patch` uses a conservative limit since patch output is typically compact.
- **truncation_tools** – Optional list of tool names to truncate. When omitted or empty, the default set is used: `diff`, `symbols`, `bash`, `shell`, `test_runner`, `lint`, `pre_check_batch`, `complexity_hotspots`, `pkg_audit`, `sbom_generate`, `schema_drift` (`src/index.ts` `defaultTruncatableTools`). A non-empty list replaces the defaults rather than extending them. Summarizer-exempt tools are always removed from the effective set (`computeEffectiveTruncatableTools`). Note that `search` and `batch_symbols` are not in the default set, so the per-tool limits shown in the example above only take effect for them if they are added via `truncation_tools`.

Truncation only runs when a `tool_output` block exists in the config (`src/index.ts`, the guard just above `defaultTruncatableTools`); without it no tool output is truncated. When a tool's output is truncated, the head lines plus a 10-line tail are kept and a footer is appended (`src/utils/tool-output.ts`):

```
[... N lines omitted ...]
Tool: <tool name>
Use /swarm retrieve <id> to get the full content
```

### Structured Search Tool — `search` (v6.45.0)

Added as the default structured search path for workspace pattern lookup. Replaces shell `grep` workarounds with a machine-readable JSON output.

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| `query` | `string` | required | Search query (literal or regex depending on `mode`) |
| `mode` | `"literal" \| "regex"` | `"literal"` | Match mode |
| `include` | `string` | unset | Comma-separated include globs (e.g. `"src/**/*.ts"`). An exact repo-relative path under a dot-directory (e.g. `".swarm/bundled-skills/<slug>/SKILL.md"`) is searched directly, bypassing hidden-directory and ignore filtering; `.git` content is never searchable |
| `exclude` | `string` | unset | Comma-separated exclude globs |
| `max_results` | `number` | `100` | Hard cap on returned matches |
| `max_lines` | `number` | `200` | Max characters per matched line |

Returns structured JSON with normalized match metadata. **Not a structural AST search** — use `ast_grep` for syntax-aware pattern matching, or combine with `symbols` and `imports` for full module analysis.

**Registered for**: architect, coder, reviewer, explorer, test_engineer.

Current output includes `matches[].file`, `matches[].lineNumber`, `matches[].lineText`, `truncated`, `total`, `query`, `mode`, `maxResults`, and `engine`. The ripgrep path uses a bounded subprocess runner with explicit `cwd`, ignored stdin, timeout, capped stdout/stderr, and cleanup. Its argv places options and globs before `--`, then the query and the path operand — `.` for glob searches, or the exact promoted paths when every include is an exact path under a dot-directory (resolved-path checked so nothing resolving into `.git/` is ever promoted; glob searches that target a dot-directory add `--hidden --no-ignore` with a `!.git` guard) — so dash-prefixed queries cannot become flags. If ripgrep is unavailable, the fallback engine performs bounded filesystem traversal, skips heavy runtime directories such as `.git` (case-insensitively, at any depth), `.swarm`, `node_modules`, build outputs, and coverage directories — except when an include pattern explicitly names a skipped directory — and discloses that it does not fully emulate ripgrep gitignore semantics.

### Structural AST Search Tool - `ast_grep`

Read-only structural search using the ast-grep CLI. The tool resolves `ast-grep` or `sg` lazily at call time, never during plugin initialization, and runs `ast-grep run --pattern <pattern> --json=stream` through the bounded external-tool runner. It supports optional `language`, comma-separated `include` and `exclude` globs, and `max_results`. Output normalizes ast-grep's JSON stream into workspace-relative `matches[]` entries with 1-based line and column numbers. It does not rewrite files.

### External QA CLI Tools

Three read-only wrappers expose high-yield external project checks without adding plugin-init probes or package dependencies:

- `actionlint_scan` runs `actionlint -format '{{json .}}'` against `.github/workflows/**/*.yml,yaml` or explicit workspace-relative workflow files, returning structured findings.
- `osv_scan` runs `osv-scanner scan --format json <path>` against a workspace-relative path and normalizes OSV vulnerability records.
- `gh_evidence` runs `gh pr view` or `gh issue view` with a bounded JSON field allowlist for review and CI evidence.

All three tools resolve their executable lazily at call time and share the bounded external-tool runner: explicit `cwd`, ignored stdin, timeout, capped stdout/stderr, and best-effort cleanup. Missing binaries return structured guidance instead of failing plugin registration.

### PR Workflow Observation Tool — `pr_workflow_status`

- `pr_workflow_status` gives the architect a single architect-only, read-only view of the current PR-workflow state under the fail-closed PR_REVIEW / PR_FEEDBACK gate. It reports local git state (HEAD, branch, detached flag, clean/dirty with a bounded changed-file list, and remotes) and a session-pinned gate summary (mode, whether the PR head is bound, base ref/sha, depth tier, base-dispatch and validation batch counts, checkout-receipt count, and a next-step hint). The gate is resolved from the caller's own `sessionID` only — it never enumerates other sessions' gate state — and it never runs a PR-controlled script (consistent with the `build_check` block, PWR-001). It uses the bounded null-on-fail git snapshot resolvers plus fixed-argv `status --porcelain` / `remote -v` / `rev-parse` reads (explicit `cwd`, ignored stdin, timeout, best-effort kill), and neutralizes author-controlled strings such as branch names and remote URLs before echoing them.
- For an **active PR_REVIEW workflow** the gate summary additionally carries a bounded `prReviewProjection` (issue #3095), so the orchestrator can see the controller's derived state without provoking a rejection. The key is absent entirely for PR_FEEDBACK, no-gate, and delegation-chain-uncertain responses. It has three sections plus disclosure fields:
  - `boundaries` — three rows in fixed order (`post_explorer` / `post_reviewer` / `post_critic`), each `settled` or `pending`, carrying the run id, the findings-artifact path, and — only on settled reviewer/critic rows — the persisted verdict-settlement digest. The run id / findings path are a SHARED, last-write-wins reference, not per-boundary evidence; `checkpointScope: 'shared-last-write-wins'` labels that in-band because the persisted schema has no per-boundary checkpoint. `settled` reflects the boundary marker only — an N-of-M settlement that disclosed liveness-dead items (issue #3182) still projects `settled`; consult the run's verdict-settlement receipt for dead-item disclosure.
  - `laneCoverage` — one row per lane declared by the base dispatches (capped at **30 rows**, `laneCoverageTruncated` flags the cut), each with lane/batch identity, accepted-finding and per-lane rejection counts, a one-line `latestFinding` marker (`<SEVERITY> <id>: <title>`, `clean`, `no-receipt`, `incomplete`, `receipt-uncertain`), and bounded finding summaries (`findings`, first **5** per lane in envelope order, `findingsTruncated` flag; each id/severity/title sanitized as a display copy — the lane/batch identity keys stay raw so consumers can join them against gate state). `laneCoverageAdmission: 'lane-record-only'` discloses that receipts are admitted on (batch, lane, mode, dual-head) identity only: the gate's enforcement admission additionally applies artifact-integrity checks (revision digest, source, digest, chars), the credited-lanes filter, and supersession — this is an observation surface, not an enforcement path. Uncertain or throwing delegation-store reads degrade rows to `receipt-uncertain`, never `no-receipt`.
  - `inventory` — the derived candidate inventory, reusing the gate's own derivation through a fail-soft read accessor. A discriminated union: the `available` arm carries sanitized display copies of the first **40** ids with `truncated` and the full `total` (the derivation validates row shape, not id content, so display copies are bounded and stripped of markup); the `unavailable` arm carries a bounded, sanitized reason. Note the projected inventory is the FULL derived candidate set — after issue #3182 the enforcement exact-cover set excludes reviewer-dead items, so the two can legitimately differ near settlement.
  - `sources` — typed per-section read health: when the recovery reader salvaged a schema-invalid gate state and dropped every `prReview*` field, `boundaries` and `laneCoverage` are marked `unavailable` with a bounded reason (the rows still project for shape stability, and the inventory refuses to fabricate the `CLEAN-REVIEW` sentinel) instead of reporting healthy-but-empty coverage.
- The projection is NOT spawn-free or write-free: the inventory read runs the gate's revision-digest computation (three bounded git processes plus changed-file hashing) on every bound PR_REVIEW call, and the lane receipt lookup performs one delegation-store read per distinct emitted batch. On a degraded store each such read retries once (25 ms) and appends to the durable delegation-health ledger, and the gate-state read path can repair/import shadow state — a status read can observably write. The healthy-path no-write behavior is pinned by a committed test (byte-identical `.swarm` tree across a settled run).

### Reviewer-Safe Patch Suggestion Tool — `suggest_patch` (v6.45.0)

Generates structured diff hunks for a target file without modifying it. Used by the reviewer agent to deliver actionable remediation artifacts in read-only review passes.

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| `file` | `string` | required | Target file path |
| `patch` | `string` | required | Unified diff body |
| `context` | `number` | `3` | Context lines per hunk |

Returns structured patch output with hunk anchors. Detects and reports stale context when the file content has changed since the patch was authored. **Not a write tool** — no file is modified. Not registered for coder agents.

**Registered for**: reviewer, architect.

### Batched Symbol Extraction — `batch_symbols` (v6.45.0)

Extracts exported symbols from multiple files in a single call. Each file is processed independently with per-file error isolation — a parse failure in one file does not affect others.

| Property | Type | Default | Description |
|----------|------|---------|-------------|
| `files` | `string[]` | required | List of file paths to analyse |
| `includeTopLevel` | `boolean` | `false` | Include non-exported top-level definitions |

Returns a per-file symbol summary with `exports`, `topLevel` (optional), `parseError`, and `empty` fields. Benchmarks show 75–98% call reduction versus sequential single-file calls. Reuses `symbols.ts` parsing logic.

**Registered for**: architect, explorer, reviewer.

### Tool-Name Normalization — `normalizeToolName` (v6.45.0)

Canonical helper for stripping namespace prefixes from tool names (e.g. `mega:search` → `search`, `mega.search` → `search`). Exposed via `src/hooks/normalize-tool-name.ts`.

| Function | Description |
|----------|-------------|
| `normalizeToolName(name)` | Returns the bare tool name string |
| `normalizeToolNameLowerCase(name)` | Returns the bare tool name in lowercase |

Replaces 13 inline `replace(/^[^:]+[:.]/, '')` regex patterns that were duplicated across `guardrails/index.ts`, `guardrails/tool-before.ts`, scope-guard.ts, index.ts, delegation-gate.ts, self-review.ts, and delegation-ledger.ts. Test-file sites are excluded — they validate the raw pattern behavior directly.

### Mode Detection (v6.13)

Swarm derives which of five architect modes the session is in from the current plan state (`detectArchitectMode`, `src/hooks/system-enhancer.ts`):

| Mode | Detected when |
|------|----------------|
| `DISCOVER` | No plan exists yet. |
| `EXECUTE` | Any task in the plan is `in_progress`. |
| `PHASE-WRAP` | A plan exists, no task is `in_progress`, and no task is `pending`. |
| `PLAN` | Otherwise: a plan exists, no task is `in_progress`, and at least one task is `pending`. |
| `UNKNOWN` | Fallback when the plan cannot be read or parsed. |

In practice the detected mode only gates prompt injection: plan and context injection blocks are suppressed during `DISCOVER` and applied in every other mode. Mode detection has no effect on tool output truncation, which runs independently after each tool call.


The Architect workflow uses explicit **MODE** labels internally to distinguish architect execution phases from project plan phases:

| MODE | Description |
|------|-------------|
| `MODE: RESUME` | Detect and restore previous session state |
| `MODE: CLARIFY` | Ask clarifying questions for ambiguous requirements |
| `MODE: DISCOVER` | Explore codebase structure and patterns |
| `MODE: CONSULT` | Consult SMEs for domain guidance |
| `MODE: PLAN` | Create or update project plan (includes CODEBASE REALITY CHECK on brownfield) |
| `MODE: CRITIC-GATE` | Plan review checkpoint before execution |
| `MODE: EXECUTE` | Task implementation with QA gates |
| `MODE: PHASE-WRAP` | Phase completion and retrospective |

> **CODEBASE REALITY CHECK (v6.29.2):** Before any planning (MODE: PLAN), spec generation (MODE: SPECIFY), or plan import, the Architect verifies the current state of every referenced item. By default it partitions the referenced surface into disjoint scopes and dispatches them as asynchronous Explorer lanes (`dispatch_lanes_async`, lane count scaled to surface size up to the 8-lane cap), continuing non-dependent work while they run and joining at a hard settlement gate (`collect_lane_results` → `all_settled`) before any spec/plan/scope/implementation work proceeds. Produces a CODEBASE REALITY REPORT with statuses: NOT STARTED, PARTIALLY DONE, ALREADY COMPLETE, or ASSUMPTION INCORRECT. This prevents planning against stale assumptions (e.g., assuming a function exists when it was already fixed). Skipped for purely greenfield projects with no existing codebase references. See `.opencode/skills/pre-phase-briefing/SKILL.md` for the full protocol.

**NAMESPACE RULE**: MODE labels refer to the architect's internal workflow phases. Project plan phases (in `.swarm/plan.md`) remain as "Phase N" to avoid confusion.

### Observable Output (v6.11)

All blocking steps require explicit printed output for visibility:

```
→ REQUIRED: Print {description}
```

This ensures:
- Clear progress tracking through gates
- Determinable failure points
- Evidence of execution for debugging

### Retry Protocol (v6.11)

On gate failure, emit structured rejection:

```
RETRY #{count}/{qa_retry_limit}
FAILED GATE: {gate_name}
REASON: {specific failure}
REQUIRED FIX: {actionable instruction}
RESUME AT: {step_5x}
```

**Failure Counting**: Track retry count against `qa_retry_limit` (config default 3, range 1-10; `src/config/schema.ts`). On reaching the limit the architect prompt says to consult the critic, replan or simplify once, then escalate to the user with the full failure history. The limit is injected into the architect prompt as `QA_RETRY_LIMIT`; it is prompt-level, not a hard runtime counter.

### Anti-Exemption Rules (v6.11)

The following rationalization patterns are explicitly blocked:

1. "It's a simple change"
2. "Just updating docs"
3. "Only a config tweak"
4. "Hotfix, no time for QA"
5. "The tests pass locally"
6. "I'll clean it up later"
7. "No logic changes"
8. "Already reviewed the pattern"

**Rule**: There are NO simple changes. There are NO exceptions to the QA gate sequence.

### Pre-Commit Rule (v6.11)

⛔ **HARD STOP** before marking any task complete:

- [ ] All QA gates passed (no overrides)
- [ ] Reviewer approval documented
- [ ] Tests pass with evidence
- [ ] No security findings

There is no override. A commit without a completed QA gate is a workflow violation.

### Task Granularity Rules (v6.11)

Tasks classified by size with strict decomposition rules:

| Size | Criteria | Decomposition Required |
|------|----------|----------------------|
| **SMALL** | 1 file, single verb, <2 hours | No |
| **MEDIUM** | 1-2 files, compound action, <4 hours | No |
| **LARGE** | >2 files OR compound verbs | **Yes** |

**Task Atomicity Checks** (Critic validates):
- Max 2 files per task (otherwise decompose)
- No compound verbs ("and", "plus", "with") in task descriptions
- Clear acceptance criteria required

---

## File Structure

```
project/
├── .swarm/
│   ├── plan.md            # Legacy phased roadmap (migrated to plan.json)
│   ├── plan.json          # Machine-readable plan with Zod-validated schema
│   ├── context.md         # Project knowledge, SME cache
│   ├── evidence/          # Per-task execution evidence
│   │   ├── 1.1/           # Evidence for task 1.1
│   │   └── 2.3/           # Evidence for task 2.3
│   ├── epic/              # Epic Mode (only while used): open epic, waves, close reports — removed by /swarm close
│   ├── epic-prior/        # Epic learning prior + past epic reports — survives /swarm close
│   └── history/
│       ├── phase-1.md     # Archived phase summaries
│       └── phase-2.md
│
├── src/
│   ├── index.ts           # Plugin entry — registers 8 hook types
│   ├── state.ts           # Shared swarm state singleton (zero imports)
│   ├── agents/            # Agent definitions and factory
│   ├── config/            # Schema, constants, loader
│   ├── epic/              # Epic Mode — one plan = one epic in parallel waves (maintainer guide: src/epic/README.md)
│   ├── commands/          # Slash command handlers (12 commands)
│   │   ├── index.ts       # Factory + dispatcher (createSwarmCommandHandler)
│   │   ├── status.ts      # /swarm status
│   │   ├── plan.ts        # /swarm plan [N]
│   │   ├── agents.ts      # /swarm agents
│   │   ├── evidence.ts    # /swarm evidence [task]
│   │   ├── archive.ts     # /swarm archive [--dry-run]
│   │   └── reset.ts       # /swarm reset --confirm
│   ├── hooks/             # Hook handlers
│   │   ├── index.ts       # Barrel exports
│   │   ├── utils.ts       # safeHook, composeHandlers, readSwarmFileAsync, estimateTokens
│   │   ├── extractors.ts  # Plan/context file parsers
│   │   ├── pipeline-tracker.ts      # Message transform (pipeline logging)
│   │   ├── context-budget.ts        # Message transform (token budget warnings)
│   │   ├── system-enhancer.ts       # System prompt transform + cross-agent context
│   │   ├── compaction-customizer.ts # Session compaction enrichment
│   │   ├── agent-activity.ts        # Tool hooks (activity tracking + flush)
│   │   ├── delegation-tracker.ts    # Chat message hook (active agent tracking)
│   │   └── cc-command-intercept.ts  # CC command interception (hard-block /reset, soft-correct /plan)
│   ├── lang/             # Language profiles, framework detector (PHP, Laravel, etc.)
│   ├── tools/             # Domain detector, file extractor, gitingest, diff, retrieve-summary
│   ├── plan/              # Plan management
│   │   └── manager.ts     # load/save/migrate/derive plan operations
│   └── evidence/          # Evidence bundle management
│       ├── index.ts       # Barrel exports
│       └── manager.ts     # CRUD: save/load/list/delete/archive evidence
│
├── tests/unit/            # 1214 tests across 54+ files (bun test)
│   ├── agents/            # creation (64), factory (20), architect-v6-prompt (15),
│   │                      # security-categories (12)
│   ├── config/            # constants (14), schema (35), loader (17), plan-schema (40),
│   │                      # evidence-schema (23), evidence-config (8),
│   │                      # review-integration-schemas (20)
│   ├── hooks/             # pipeline-tracker (16), utils (25), system-enhancer (58),
│   │                      # compaction-customizer (26), context-budget (23),
│   │                      # extractors (32), agent-activity (14), delegation-tracker (16),
│   │                      # guardrails (39), system-enhancer-v6 (18), cc-command-intercept (23 unit + 22 adversarial)
│   ├── commands/          # status (6), plan (9), agents (28), index (11),
│   │                      # archive (8), benchmark (5)
│   ├── evidence/          # manager (25)
│   ├── plan/              # manager (40)
│   ├── tools/             # domain-detector (30), file-extractor (16), gitingest (5),
│   │                      # diff (22), retrieve-summary (28)
│   ├── smoke/             # packaging (8)
│   └── state.test.ts      # Shared state (31)
│
├── tests/adversarial/     # 22 adversarial tests for cc-command-intercept (bun test)
└── dist/                  # Build output (ESM)
```

### plan.md Schema

```markdown
# Project: [Name]
Created: [ISO date]
Last Updated: [ISO date]
Current Phase: [N]

## Overview
[1-2 paragraph project summary]

## Phase 1: [Name] [STATUS]
Estimated: [SMALL/MEDIUM/LARGE]

- [x] Task 1.1: [Description] [SIZE]
  - Acceptance: [Criteria]
- [ ] Task 1.2: [Description] [SIZE] (depends: 1.1)
  - Acceptance: [Criteria]
  - Attempt 1: REJECTED - [Reason]
  - Attempt 2: REJECTED - [Reason]
- [BLOCKED] Task 1.3: [Description]
  - Reason: [Why blocked]

## Phase 2: [Name] [PENDING]
...
```

### context.md Schema

```markdown
# Project Context: [Name]

## Summary
[What the project does, who it's for]

## Technical Decisions
- [Decision]: [Rationale]

## Architecture
[Key patterns, file organization]

## SME Guidance Cache
### [Domain] (Phase [N])
- [Guidance point]

## Patterns Established
- [Pattern]: [Where/how used]

## Known Issues / Tech Debt
- [ ] [Issue to address later]

## File Map
- [path]: [Purpose]
```

---

## Agent Permissions

| Agent | Read | Write | Execute | Delegate |
|-------|:----:|:-----:|:-------:|:--------:|
| architect | ✅ | ✅ | ✅ | ✅ |
| explorer | ✅ | ❌ | ❌ | ❌ |
| sme | ✅ | ❌ | ❌ | ❌ |
| coder | ✅ | ✅ | ✅ | ❌ |
| reviewer | ✅ | ❌ | ❌ | ❌ |
| critic | ✅ | ❌ | ❌ | ❌ |
| test_engineer | ✅ | ✅ | ✅ | ❌ |

### Architect-Only Tools

Some tools are restricted to the architect and cannot be called by other agents:

| Tool | Purpose |
|------|---------|
| `update_task_status` | Mark plan tasks as `pending \| in_progress \| completed \| blocked` |
| `write_retro` | Write retrospective evidence bundles before `phase_complete` |
| `declare_scope` | Pre-declare which files the coder may modify for a given task |
| `epic_next_wave` | Epic Mode only (granted when `epic.mode.enabled: true`): closes the active wave and issues the next wave of tasks with non-conflicting declared scopes; the delegation gate admits coders only for the active wave |
| `epic_phase_review` | Epic Mode only: dispatches the read-only phase reviewer, then the phase critic, and writes `.swarm/evidence/{phase}/epic-phase-review.json`, which the `epic_phase_readiness` gate in `phase_complete` requires while an epic is open |

### Gate and workflow tool contracts

The tools below take part in phase completion, mutation testing, and the PR workflows. Tools marked architect-only are not granted to other agents.

| Tool | Contract |
|------|----------|
| `phase_complete` | Produces a complete, bounded, read-only gate report, revalidates the exact plan, config, and evidence snapshot under lock, and commits the phase only when every applicable gate still passes. |
| `run_phase_review` | Architect-only. Runs the bounded final-review engine and persists complete, content-addressed review evidence for `phase_complete`. |
| `repair_gate_evidence` | Architect-only. Rebuilds recoverable task evidence from durable requirements. It recovers receipt-backed legacy marker wedges, and the exact sentinel-only state the historical repair flow emitted. It requires fresh coder settlement and refuses every other receipt-less reconstruction without changing state. |
| `repair_knowledge_receipt_ledger` | Architect-only. Validates receipt projections, or salvages a corrupt authoritative ledger while requiring re-evaluation of the same phase (same label or same phase number) in the same session, and of other sessions whose open critical directives were dropped. Releases the block of an ended session with an audited reason. Names the next step when it cannot free space and the archive file to restore when one is damaged. |
| `record_directive_override` | Architect-only. Records explicit critical-directive authorization separately from phase completion. Unreadable authority cannot be overridden. |
| `mutation_test` | Applies LLM-generated mutation patches to source files and runs the tests to measure the kill rate. The verdict is pass, warn, or fail against configurable thresholds, or skip when the run cannot be evaluated (no test files given, scope exceeded, or an execution failure). Used by the `mutation_test` gate, which is opt-in and off by default. |
| `generate_mutants` | Architect-only. Generates LLM-based mutation patches, 3 to 5 per function (the range requested in the generation prompt, `src/mutation/generator.ts:146`) across six types (off-by-one, null substitution, operator swap, guard removal, branch swap, side-effect deletion), for `mutation_test`. It returns a SKIP verdict on LLM failure instead of throwing. |
| `write_mutation_evidence` | Architect-only. Writes mutation gate results atomically to `.swarm/evidence/{phase}/mutation-gate.json`. It accepts a verdict (PASS, WARN, FAIL, SKIP), kill-rate metrics, and optional survived-mutant details, and lowercases the verdict before persisting. |
| `parse_lane_candidates` | Architect-only. Parses `[CANDIDATE]` rows and micro-lane `[CLEAN]` attestations from a lane `output_ref`. It supports asserted batch families, preserves dispatch provenance, and persists sidecar JSONL records. |
| `write_pr_review_trigger_eval` | Architect-only. Validates the exact set of 11 mandatory PR-review micro-lane IDs, requires completed provenance for all repository-agnostic lanes, verifies the claimed merge base against an exact live base ref, rejects every `NO-MATCH` waiver, and atomically persists `.swarm/pr-review/<run_id>/trigger-eval.json`. |
| `complete_pr_workflow` | Architect-only. Validates terminal PR-review or PR-feedback coverage. PR feedback uses a two-call arm and publish protocol, and the gate clears only after the approved content is observed on both the bound remote-tracking ref and the actual remote branch. |
| `run_pr_feedback_stage_a` | Architect-only. Executes targeted reproduction and regression checks, an exact `git diff --check`, and every mechanically applicable workspace, category, or source build, typecheck, and lint obligation. It persists content-bound Stage A receipts before the ordered feedback review gates. |
| `git_blame` | Per-line blame metadata (sha, author, date, summary) from `git blame --porcelain`, with optional line-range filtering. |
| `diff` | Structured git diff with contract-change detection. `summaryOnly` returns the file list with addition and deletion counts. |
| `test_runner` | Detects and runs the project's tests. The `bail` parameter injects framework-specific flags to stop at the first failure. |
| `symbols` | Extracts exported symbols from source files. The `workspace` (boolean) and `name` (string) parameters search symbols across files. |
| `context_status` | Read-only report of context-window headroom (tokens used, model limit, usage percent, threshold state, model ID, provider). It works even when `context_budget.enabled` is `false`. |

`incremental_verify` is a post-coder hook for TypeScript and JavaScript, Go, Rust, Python, and C#. It is configured by `incremental_verify.*` and is not a registered tool. `pre_check_batch` runs lint, secretscan, SAST, and the quality budget in parallel.

---

## File Locking for Concurrent Write Safety

Swarm uses file locking to prevent concurrent writes from corrupting shared state files. Even when tasks execute serially (the default fallback; v8 parallel-first execution and Epic Mode waves can run coders concurrently in isolated worktrees), agents may still race on `plan.json` and `events.jsonl` during phase transitions or when multiple sessions interact with the same project.

### Implementation

- **Mechanism**: an exclusive-create (`wx`) `<sha256>.lck` file under the locks directory that holds an owner payload (owner pid and nonce), in `src/parallel/file-locks.ts`; up to 5 acquire attempts with short backoff (10ms→80ms between attempts); acquisition breaks only a lock whose owner pid is provably dead. A lock whose owner process is still alive is never removed because of its age. All agents run inside the same plugin process, so they share one pid. Release is identity-fenced so a lock is only unlinked by its owner.
- **Lock acquisition**: `tryAcquireLock(directory, filename, agentName, taskId)` before every write to a shared state file
- **Lock release**: the release callback is called in a `finally` block to ensure cleanup even on error
- **Tagging**: Each lock records the agent name and task context in its owner payload. A contended acquire does not return them, so the lock-contention error message cannot name the holder (see [Plan file locking](plan-durability.md#plan-file-locking))

### Protected Files

| File | Tool | Lock Behavior |
|------|------|---------------|
| `.swarm/plan.json` | `update_task_status` | Exclusive lock acquired before calling `updateTaskStatus()`. Lock losers return `success: false` with retry guidance in `recovery_guidance`. |
| `.swarm/plan.json` | `phase_complete` | Exclusive lock acquired before the phase transition is committed. On contention nothing is committed and the call returns `success: false` with `reason: "PHASE_COMMIT_LOCKED"` and `recovery: { kind: "retry", action: "phase_complete" }`; a lock-acquisition filesystem error returns `PHASE_COMMIT_LOCK_ERROR` (`src/tools/phase-complete.ts`). |
| `.swarm/events.jsonl` | `phase_complete` (and every other core event producer) | Appends go through the core event store seam (`src/events/core-events.ts`), which holds the exclusive `.swarm/events.lock` (`wx` create, 5-min stale-break, bounded ~100 ms retry) for EVERY write — appends, compaction, and the authority-index update. On sustained contention the seam throws a typed `CORE_EVENT_STORE_LOCKED` that producers map onto their own contracts (operational producers catch+warn; the retry-escalation and repair-audit producers hard-fail with their pre-existing audit-locked codes). No producer ever appends without the store lock (issue #2039). |

### `update_task_status` Lock Semantics

```
Caller A: tryAcquireLock(plan.json) → acquired=true → write → release
Caller B: tryAcquireLock(plan.json) → acquired=false → returns { success: false, recovery_guidance: <retry guidance> }
```

Only one call wins. The loser receives (the holder is named only generically):
```json
{
  "success": false,
  "message": "Task status write blocked: plan.json is locked by another agent (task: unknown)",
  "errors": ["Concurrent plan write detected — retry after the current write completes"],
  "recovery_guidance": "Wait a moment and retry update_task_status. A lock held by a running process never expires; a lock whose owner process has exited is normally broken automatically (up to 5 minutes after a recent break attempt), and an empty, unreadable or malformed lock file is broken automatically once it is more than 5 minutes old."
}
```

The architect should retry after a short delay. Sequential calls (no contention) always succeed.

### Why Not Just Serial Execution?

Tasks execute serially by default (concurrent coders run only for provably disjoint v8 task groups or an Epic Mode wave, each in its own worktree), but the architect may dispatch multiple concurrent agent sessions or tool calls that race on plan/event file writes. Locking provides a second layer of protection against corruption from:

1. Concurrent `update_task_status` calls from different sessions
2. `phase_complete` concurrent `plan.json` commits and `events.jsonl` appends
3. Race conditions during session rehydration or recovery

### Lock Recovery

If a lock-holding process crashes, its lock is broken on a later acquire attempt once its owner pid is provably dead. A lock file that is empty, unreadable or malformed (for example, left by a crash before its owner was written) is broken on a later acquire attempt once it is more than 5 minutes old. A lock whose owner pid is alive is never expired by age, so a hung (but still running) holder keeps the lock until it releases it or the process exits. Beyond the internal 5-attempt acquire loop, Swarm does not retry on lock contention — the architect receives the error and decides when to retry. The `events.jsonl` completion event for `phase_complete` is appended after the phase transition commits and the `plan.json` lock is released; a failed append does not undo the transition and is reported as a warning.

---

## Exact-Task Terminal Reconciliation

Task workflow evidence is the authority for completion, blockage, and session
closure. The plan projection can lag or be stale; exact-task evidence cannot be
silently "filled in" from a terminal plan status alone.

`/swarm close` therefore reconciles tasks in two stages:

- `src/workflow/close-terminal.ts` settles each target task under the
  established plan-lock then task-evidence-lock order.
- `src/plan/manager.ts:closePlanTerminalState()` persists the final phase and
  projection snapshot only after exact-task evidence has converged.

The truthful non-success terminal is workflow state `closed` with outcome
`task_closed`. It records that a session ended with unfinished work, but it is
not success and must never overwrite authoritative `complete`. When exact
evidence already proves `complete`, close preserves that evidence and
reconciles the task projection back to plan status `completed`.

Close recovery is bound to plan identity. New ledgers persist a random
`plan_epoch` in the `plan_created` root payload; legacy ledgers adopt exactly
one backward-readable snapshot with `source: "plan_epoch_adopted"`. Version-2
close WALs store both `planIdentityHash` and `planEpoch`, so a stale close WAL
cannot replay into a later plan that reused the same task ID.

---

## Failure Handling

### Task Rejection

```
Attempt 1: @coder implements
           @reviewer rejects with feedback
           
Attempt 2: @coder fixes based on feedback
           @reviewer rejects again
           
Attempt 3: @coder fixes again
           @reviewer rejects
           
Escalation: Architect handles directly
            OR re-scopes task
            Document in plan.md
```

### Blocked Tasks

```
Task cannot proceed (external dependency):
├── Mark [BLOCKED] in plan.md
├── Record reason
├── Skip to next unblocked task
└── Inform user
```

### Agent Failure

```
Agent times out or errors:
├── Retry once
├── If still failing:
│   └── Architect handles directly
└── Document in context.md
```

### Model Fallback (v6.33)

When a provider returns a transient model error (rate limit, 429, 503, timeout, overloaded, model not found, quota), fallback advancement is performed by the event handler in `src/index.ts` (~4097-4165), not by the guardrails `toolAfter` hook:

1. The error text is classified with `classifyProviderFailure` / `isRetryableProviderFailure` (`TRANSIENT_MODEL_ERROR_PATTERN` lives in `src/utils/provider-error-classification.ts`).
2. For a subagent Task dispatch that has a registered route, the handler calls `advancePendingTaskModelRoute` (`src/models/task-model-routing.ts`, `src/index.ts` ~4025-4036) to advance the route's chain; this routed branch pushes no `MODEL FALLBACK` advisory (on v2 hosts it may rewrite the registered agent's model for sticky-eligible errors). Otherwise, for a role with configured `fallback_models` on the primary session, `advanceSessionFallbackSelection` (`src/models/task-model-routing.ts`) advances a per-session, role-scoped fallback chain.
3. On that primary-session branch only (`src/index.ts` ~4136, ~4162), a `MODEL FALLBACK: [primary-model-fallback:<role>]` (or `...-exhausted:<role>`) advisory is pushed to `session.pendingAdvisoryMessages`, and the advanced model is applied at the next chat-message boundary (or by rewriting the registered agent's model on v2 hosts).

The architect's model-divergence advisories check the current role, swarm, and model chain against the live primary-session fallback selection without extending its lifetime. A matching fallback can suppress a warning even when its chain is exhausted. Suppression ends when the selection expires, so a turn that outlasts the selection may receive the config note. The resume advisory compares the earliest timestamped response from the current architect at or after rehydration with the last model from the snapshot. When the host omits the assistant agent, the response's parent user message identifies it. While waiting for an attributable response, the hook also defers the config note and preserves the snapshot's last observed model. Once a response qualifies, the config note and observation bookkeeping use the newest eligible model.

**Configuration:** Per-agent `fallback_models` array (max 3) in `AgentOverrideConfigSchema`:

```typescript
export const AgentOverrideConfigSchema = z.object({
  model: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
  disabled: z.boolean().optional(),
  fallback_models: z.array(z.string()).max(3).optional(),
});
```

### Bounded Coder Revisions (v6.33)

When a task requires multiple coder attempts (e.g., reviewer rejections), the guardrails hook tracks revision counts and warns when limits are approached.

**State fields:**
- `session.coderRevisions` — Number of times the coder has been re-delegated for the current task
- `session.revisionLimitHit` — Boolean flag set when `coderRevisions >= max_coder_revisions`

**Detection:** The `toolAfter` hook in `guardrails/index.ts` increments `session.coderRevisions` when a coder delegation completes:

```typescript
// In guardrails/index.ts toolAfter handler
if (delegation.isDelegation && delegation.targetAgent === 'coder') {
  if (!session.revisionLimitHit) {
    session.coderRevisions++;
    const maxRevisions = cfg.max_coder_revisions ?? 5;
    if (session.coderRevisions >= maxRevisions) {
      session.revisionLimitHit = true;
      session.pendingAdvisoryMessages.push(
        `CODER REVISION LIMIT: Agent has been revised ${session.coderRevisions} times ` +
          `(max: ${maxRevisions}) for task ${session.currentTaskId ?? 'unknown'}. ` +
          `Escalate to user or consider a fundamentally different approach.`
      );
    }
  }
}
```

**Reset:** `coderRevisions` resets to 0 when a new coder delegation is dispatched (unless `revisionLimitHit` is already true).

**Configuration:** `guardrails.max_coder_revisions` in `GuardrailsConfigSchema` (default: 5, range: 1–20).

**Snapshot persistence:** Both `coderRevisions` and `revisionLimitHit` are serialized in `SerializedAgentSession` and restored on session rehydration.

---

## Why Serial Execution?

Parallel execution causes:
- Race conditions in file modifications
- Context inconsistency between agents
- Non-deterministic outputs
- Debugging nightmares

Serial execution provides:
- Predictable order of operations
- Clear causal chain
- Reproducible results
- Easy debugging

**Correctness > Speed**

Two governed exceptions exist, both earned by proof rather than assumed: v8 parallel-first execution for provably file-disjoint task groups, and opt-in Epic Mode (`epic.mode.enabled`), where `epic_next_wave` issues waves whose declared scopes don't conflict, every coder runs in an isolated worktree, and per-task QA still runs for every task. See [modes.md](modes.md#epic-mode-preview).

---

## Why QA Per Task?

QA at the end causes:
- Accumulated bugs
- Cascading failures (Task 3 builds on buggy Task 2)
- Massive rework
- Lost context on what each task was supposed to do

QA per task provides:
- Immediate feedback
- Issues fixed while context is fresh
- No bug accumulation
- Clear task boundaries

### v6.9.0 Quality Gates (6 New Gates)

v6.9.0 "Quality & Anti-Slop Tooling" adds 6 automated gates to the pre-reviewer pipeline. v6.10.0 adds parallel batch execution for faster QA gates:

| Gate | Purpose | Local-Only |
|------|---------|------------|
| `syntax_check` | Tree-sitter parse validation across 20 languages | ✅ |
| `placeholder_scan` | Anti-slop detection for TODO/FIXME/stubs | ✅ |
| `sast_scan` | Static security analysis with 68 rules across 8 languages | ✅ |
| `sbom_generate` | CycloneDX SBOM generation for dependencies | ✅ |
| `build_check` | Build/typecheck verification | ✅ |
| `pre_check_batch` | Parallel verification batch (4x faster) | ✅ |
| `quality_budget` | Maintainability threshold enforcement | ✅ |

**Local-Only Guarantee**: All v6.9.0 gates run without Docker, network connections, external APIs, or cloud services. Optional enhancement via Semgrep (if already on PATH).

---

## Why Persistent Files?

Session-only memory causes:
- Lost progress on session end
- No way to resume projects
- Re-explaining context every time
- No institutional knowledge

Persistent `.swarm/` files provide:
- Resume any project instantly
- Knowledge transfer between sessions
- Audit trail of decisions
- Cached SME guidance (no re-asking)

---

## Hooks System

The hooks system is the foundation of v5.1.x+, extended in v6.0.0 with config-aware hint injection. All features are built as hook handlers registered on OpenCode's Plugin API.

### Core Utilities

- **`safeHook(handler)`** — Wraps any hook handler in a try/catch. Errors are logged at warning level; the original payload is returned unchanged. This ensures no hook can crash the plugin.
- **`composeHandlers<I,O>(...handlers)`** — Composes multiple handlers for the same hook type into a single handler. Runs handlers sequentially on shared mutable output. Each handler is individually wrapped in `safeHook`.
- **`readSwarmFileAsync(directory, filename)`** — Reads `.swarm/` files using `Bun.file().text()`. Returns empty string on missing files.
- **`estimateTokens(text)`** — the CANONICAL char→token heuristic (`Math.ceil(len × 0.33)`), plus `estimateTokensFromCharCount` / `estimateCharsForTokens`. Every char/token conversion in the plugin routes through this one module (issue #1616/#2107); provider-reported token usage is authoritative when available. Enforced by the standalone inline-formula gate `bun run check:token-formula` (`scripts/check-token-formula.ts`, issue #1616/#2107).

### Hook Registration Table

| Hook Type | Handler | Purpose |
|-----------|---------|---------|
| `experimental.chat.messages.transform` | `composeHandlers(pipelineTracker, contextBudget, ccCommandInterceptHook)` | Pipeline logging + token budget warnings; progressive task disclosure; deliberation preamble injection; tier-based behavioral prompt trimming; CC command interception (hard-block /reset, soft-correct /plan, log HIGH severity) |
| `experimental.chat.system.transform` | `systemEnhancerHook` | Inject phase/task/decisions + cross-agent context; reviewer receives semantic AST diff summary with blast radius (consumers count) from `buildSemanticDiffBlock()` |
| `experimental.session.compacting` | `compactionHook` | Enrich compaction with bounded, summary-only structured-plan/context facts |
| `command.execute.before` | `safeHook(commandHandler)` | Handle `/swarm` slash commands |
| `tool.execute.before` | `safeHook(activityHooks.toolBefore)` | Track tool usage per agent; append written file paths to `modifiedFilesThisCoderTask`; reset tracking on coder delegation |
| `tool.execute.after` | `safeHook(activityHooks.toolAfter)` | Record tool results + trigger flush; advance per-task state machine on gate completions; populate `lastGateOutcome`; check scope containment after coder task; set `lastScopeViolation` on drift |
| `chat.message` | `safeHook(delegationHandler)` | Track active agent per session and advance state to `coder_delegated`; observed FILE text is not itself authorization |

### Composition Constraint

The OpenCode Plugin API allows **one handler per hook type**. When multiple features need the same hook type (e.g., pipeline-tracker and context-budget both use `experimental.chat.messages.transform`), they must be composed via `composeHandlers()` into a single registered handler.

---

## Dual-Host Plugin Entry (OpenCode 1.x and 2.x)

The plugin's default export is a **dual-shape** object `{ id, server, setup }` (decision record: [ADR-0003](decisions/0003-opencode-v2-plugin-api.md)). OpenCode 1.x hosts call `server()` — the byte-stable v1 path whose registration table is above. OpenCode 2.x hosts decode the same export on the `setup` branch (excess keys ignored) and call `setup(ctx)`. The v2 adapter reuses the SAME initialization core (`runServerInit`) and the SAME v1 hook set — it only translates registration surfaces.

The adapter lives in `src/host/v2/`, one module per domain:

| File | Domain |
|------|--------|
| `setup.ts` | `setup(ctx)` entry — builds a synthetic PluginInput (project directory + the session-client shim) injected into the shared `runServerInit` core, seeds v1 session state, registers every domain within bounded budgets, and returns the Cleanup that unwinds them |
| `tools.ts` | `ctx.tool.transform` per tool from the same `buildPluginToolObject()` map; ToolContext synthesis (`abort` ← `signal`, `metadata` → `progress`, permission `ask` bridged fail-closed) |
| `hooks.ts` | `ctx.tool.hook("execute.before"/"execute.after")` and the compaction hook — payload translation (`input`↔`args`, `id`↔`callID`) with in-place write-backs |
| `guidance.ts` | `ctx.session.hook("context")` — the v1 chat-transform chains against a translated view; `swarm-guidance:*` carriers re-homed into `event.system` (`event.system`/`event.messages` mutated in place — the dual of the v1 `output` rule) |
| `events.ts` | v2→v1 event-name map driving the detached `ctx.event.subscribe()` pump |
| `agents-commands.ts` | the v1 `config` hook invoked against a synthetic `opencodeConfig`; `.agent` table onto `ctx.agent.transform`, the command table onto `ctx.command.transform` (native dispatch, expanded template as fallback) |
| `session-client.ts` | the **session-client shim** — a feature-detected `session.{create,prompt,abort,delete,get}` subset over `ctx.session` bridged into the v1 client surface; consumers whose surface the shim does not carry keep their client-absent/typed-refusal paths |
| `model-apply.ts` | re-applies the chat-boundary model advance on v2 through the registered `ctx.agent.transform` surface |
| `types.ts` | vendored structural types for `@opencode/plugin@2.4.3` (provenance-headed; deliberately no runtime dependency) |

Every v1 surface the plugin registers has exactly one row in [docs/host/v2-hook-inventory.md](host/v2-hook-inventory.md) — that table is the authority for v2 destinations and per-surface deltas; it is not restated here.

The dual-host contract is enforced by a dedicated CI lane (issue #2910): a merge-queue `v2-host-smoke` cell in `ci.yml` (Node dual-shape load with bounded `setup()` timing in the repro-704 deadline class, a pinned real-host `@opencode/cli@2.0.29` auth-free load/registration proof, and the v1/v2 guidance-parity fixture test), a weekly host-contract v2 digest leg (`scripts/check-host-contract-v2.ts` — a dual-corpus structural digest over the npm `@opencode/plugin`/`schema`/`client` d.ts corpus and the `sst/opencode` host sources, compared against the committed 2.4.3 corpus fixture; advisory on PRs, blocking on the weekly run), and a drift-check vendored-pin freshness notice for the 2.4.3 type pin. The 2.0.29 real-host smoke remains the runtime qualification floor; the 2.4.3 corpus refresh alone does not qualify newer runtime behavior.

---

## Intelligence & Audit Tools (v6.5)

Five new tools extend the architect's decision-making capabilities with intelligence gathering and QA auditing, plus a framework detection layer for first-class framework-specific tooling.

### `todo_extract` — Annotation Scanner
Extracts `TODO`, `FIXME`, and `HACK` annotations across the codebase using regex matching and file discovery (Node.js native glob for cross-platform safety).

**Usage**: Phase 0 (resume check) or Phase 2 (discovery) to identify pre-existing work items and prioritize planning.

**Input**: `paths` (directory whitelist), `tags` (annotation types), `exclude` (directory patterns)  
**Output**: Structured JSON with file, line, tag, and content for each annotation

**Safety**: Validates paths against workspace root, rejects shell metacharacters, enforces file size limits

### `evidence_check` — Completeness Auditor
Audits completed tasks in `.swarm/evidence/` against required evidence types (review, test, diff, approval) and ensures a valid retrospective evidence bundle exists before a phase can be completed.

**Usage**: Phase 6 (phase complete) to verify every task has sufficient QA artifacts

**Input**: Task ID pattern (wildcard support)  
**Output**: JSON with per-task evidence status, missing types, and overall completeness score

**Safety**: Validates task ID format (N.M, N.M.P, retro-N, or internal tool IDs), skips symlinks, reads JSON with size limits

### `check_gate_status` — Task Gate Status Query
Read-only tool to query the gate status of a specific task. Reads `.swarm/evidence/{taskId}.json` and EvidenceBundle entries and returns structured JSON describing which gates have passed, which are missing, and the overall task status.

**Usage**: Any phase to check task completion status without mutating evidence

**Input**: `task_id` (task identifier in N.M, N.M.P, retro-N format, or internal tool ID like "sast_scan", "quality_budget", etc.)  
**Output**: JSON with `taskId`, `status` (all_passed|incomplete|no_evidence), `required_gates`, `passed_gates`, `missing_gates`, `gates` map, `message`, `todo_scan` (advisory TODO count if available), `secretscan_verdict` (v6.33), and the durable workflow lifecycle snapshot `workflow` (`{state, generation}` or `null`) plus an optional `workflow_attribution_hint` string present only when the task is wedged at `coder_delegated` with no attributed pre-check gate — the read-side diagnostic for the post-`/swarm reset-session` `TASK_WORKFLOW_STAGE_A_REQUIRED` wedge (issue #2315). An optional `prior_campaign_evidence` string is present only when the evidence's plan-identity stamp names a different plan than the current `.swarm/plan.json`; it is advisory and never changes `status`.

**Secretscan verdict (v6.33, diff-scoped since #3092)**: The tool scans EvidenceBundle entries for `secretscan` type evidence using the `isSecretscanEvidence` type guard. When secretscan entries are found, it reports:
- `pass` — Zero NEW secrets on changed lines (evidence carries `new_findings_count`; legacy evidence without the counter falls back to the total `findings_count`), no incomplete coverage, and no zero-coverage, counter-contradiction, or truncation condition. A `new + preexisting ≠ total` counter contradiction reverts to the total (fail-closed)
- `fail` — NEW secrets detected (legacy: any secrets), or the scan was truncated / incomplete / zero-coverage / count-mismatched; status becomes `incomplete` and task is BLOCKED
- `not_run` — No secretscan evidence found for this task

When the verdict is blocked for incomplete coverage rather than findings, the message names the coverage failure instead of claiming secrets were found. The persisted secretscan evidence also carries bounded `incomplete_paths` entries so the gate can surface the affected paths and reasons without dumping an unbounded scan trace.

**Safety**: Validates task ID format against three accepted patterns (canonical N.M or N.M.P numeric format, retrospective format retro-N, or internal tool IDs like sast_scan/quality_budget/syntax_check/placeholder_scan/sbom_generate/build/secretscan), enforces path containment within workspace `.swarm/evidence/` directory, reads-only (no writes)

### `pkg_audit` — Vulnerability Scanner
Wraps `npm audit`, `pip-audit`, `cargo audit`, and `composer audit` via Bun.spawn to identify security vulnerabilities in project dependencies.

**Usage**: Phase 2 (discovery) or Phase 6 (phase complete) to scope security risk and feed results to reviewer

**Input**: `ecosystem` (npm|pip|cargo|composer), `days` (vulnerability age), `top_n` (limit results)  
**Output**: Structured CVE data with severity, patched versions, and advisory URLs

**Safety**: Validates enum args strictly, bounds-checks integers (1-365 days, 1-100 results), enforces timeout via Promise.race

### `complexity_hotspots` — Risk Mapper
Combines cyclomatic complexity analysis with git churn metrics to identify high-risk modules before implementation.

**Usage**: Phase 0/2 (early warning) or Phase 6 (post-implementation assessment) to flag modules needing stricter QA

**Input**: `paths` (file patterns), `metrics` (complexity|churn|both)  
**Output**: Ranked list of risky files with complexity score, recent commits, and risk level

**Safety**: Uses Bun.spawn for git commands (not shell pipes), parses output in JavaScript, cross-platform path handling

### `schema_drift` — API Contract Auditor
Compares OpenAPI specification files against actual route implementations to surface undocumented routes and phantom spec paths.

**Usage**: Phase 6 (when API routes were modified) to catch documentation drift before release

**Input**: `spec_file` (path to OpenAPI JSON/YAML), `routes_dir` (implementation directory)  
**Output**: Drift report with missing implementations, extra routes, and parameter mismatches

**Safety**: Validates spec file extension whitelist and size limits (<10MB), uses lstatSync to skip symlinks, YAML parsing with regex `g` flag for multi-line patterns

### `doc_scan` + `doc_extract` — Two-Pass Documentation Discovery

Implements a two-pass progressive disclosure for documentation: Pass 1 indexes docs at plan time, Pass 2 extracts relevant constraints at task start.

#### Pass 1: `doc_scan` — Documentation Indexer

Scans project documentation files and builds an index manifest at `.swarm/doc-manifest.json`.

**Usage**: Phase 4 (PLAN mode) to build documentation index before tasks begin

**Input**: `force` (optional boolean, force re-scan even if cache is valid)  
**Output**: JSON with `success`, `files_count`, `cached`, and full `manifest` object

**Manifest schema**:
```typescript
interface DocManifest {
  schema_version: 1;
  scanned_at: string;        // ISO timestamp
  files: DocManifestFile[];  // Sorted by path
}

interface DocManifestFile {
  path: string;     // Relative to project root
  title: string;    // First # heading or filename
  summary: string;  // First non-empty paragraph (max 200 chars)
  lines: number;    // Total line count
  mtime: number;   // fs.statSync().mtimeMs for cache invalidation
}
```

**Discovery patterns**: Uses `doc_patterns` from `DocsConfigSchema` plus extras (`ARCHITECTURE.md`, `CLAUDE.md`, `AGENTS.md`, `.github/*.md`, `doc/**/*.md`). Skips `node_modules`, `.git`, `.swarm`, test files, and type definitions.

**Caching**: mtime-based — only re-scans if any indexed file has changed since last scan.

#### Pass 2: `doc_extract` — Constraint Extractor

Reads the manifest, scores docs against task context using Jaccard bigram similarity, and extracts actionable constraints into `.swarm/knowledge.jsonl`.

**Usage**: Phase 5 (EXECUTE mode) at task start to load relevant documentation constraints

**Input**: `task_files` (array of file paths), `task_description` (string)  
**Output**: JSON with `success`, `extracted` count, `skipped` count, and per-doc `details` with score and constraints

**Algorithm**:
1. Read `.swarm/doc-manifest.json` (or generate via `doc_scan` if missing)
2. Build task context from `task_files` + `task_description`
3. Compute Jaccard bigram similarity between task context and each doc's `{path, title, summary}`
4. For docs with score > 0.1 relevance threshold, read full content and extract constraints
5. Extract lines matching constraint patterns: `MUST`, `MUST NOT`, `SHOULD`, `SHOULD NOT`, `DO NOT`, `ALWAYS`, `NEVER`, `REQUIRED`; or bullet points with action words
6. Dedup against existing `.swarm/knowledge.jsonl` entries via `findNearDuplicate` (0.6 similarity threshold)
7. Append non-duplicate constraints as `SwarmKnowledgeEntry` objects

**Constraints**: Max 5 per document, 15-200 characters each, markdown stripped.

### `framework_detector` — Laravel Framework Detection (Phase 3)

Detects Laravel projects via multi-signal logic in `src/lang/framework-detector.ts`. Requires 2-of-3 signals for a positive detection:

| Signal | Check |
|--------|-------|
| `artisan_file` | `artisan` CLI script exists at project root |
| `laravel_dep` | `laravel/framework` present in `composer.json` |
| `app_config` | `config/app.php` exists |

**Usage**: During discovery (Phase 2) or before test command resolution, to activate Laravel-specific tooling overlays.

**Output**:
```typescript
interface LaravelDetectionSignals {
  hasArtisanFile: boolean;
  hasLaravelDep: boolean;
  hasAppConfig: boolean;
  signals: ('artisan_file' | 'laravel_dep' | 'app_config')[];
  detected: boolean;  // true when 2+ signals present
}

interface LaravelCommandOverlay {
  test: string;           // "php artisan test"
  lint: string[];         // ["vendor/bin/pint", "vendor/bin/php-cs-fixer fix"]
  analyze: string[];       // ["vendor/bin/phpstan analyse", "vendor/bin/phpstan analyse --memory-limit=1G"]
  audit: string;          // "composer audit --locked --format=json"
}
```

**SAST rules active for Laravel projects**: `sast/php-laravel-sql-injection`, `sast/php-laravel-mass-assignment`, `sast/php-laravel-destructive-migration`

**Common Security Patterns

All five tools follow strict security practices:
- **Path validation**: `path.resolve()` + `startsWith(workspaceRoot + path.sep)` prevents traversal bypass
- **Command execution**: Bun.spawn with array args (never string concat) to prevent shell injection
- **Timeout protection**: Promise.race on all async operations to prevent hangs
- **Input validation**: Enum/range checks on all user-supplied arguments
- **File access**: Node.js native fs (not shell grep/find) for cross-platform safety

---

## Context Pruning

The context pruning system now incorporates several new controls introduced in v6.14.12:

- **Provider‑aware model limits** – the context window is resolved per model through the single derivation in `src/config/context-window.ts`: an explicit `context_budget.model_limits` override first, then the live `model.limit.context` the OpenCode host reports for the active provider/model pair, then a static fallback table, then a last-resort constant. Because the host's model catalog is keyed `providers[providerID].models[modelID]`, provider-specific caps are already reflected in the live value.
- **Priority‑based pruning tiers** – messages are classified using the `MessagePriority` tiers (CRITICAL, HIGH, MEDIUM, LOW, DISPOSABLE). Lower‑priority messages are removed first when the token budget is exceeded.
- **Agent‑switch enforcement** – when `enforce_on_agent_switch` is true, a hard context reset is triggered whenever the active agent changes (e.g., from `explorer` to `coder`).
- **Tool‑output masking** – during enforcement, a completed tool output in a turn not protected by `preserve_last_n_turns` is masked when it is older than the `recent_window` **or** longer than `tool_output_mask_threshold` **characters** (either condition suffices; `shouldMaskToolOutput` in `src/hooks/context-budget.ts`), preventing budget overruns. Masking, like pruning below, mutates only the outgoing request — persisted history and stored tool results are never rewritten.

These enhancements work together to keep the architect’s context within limits while preserving the most important information.

Context pruning manages the architect's context window to prevent overflow.

### Token Budget Tracker

Registered on `experimental.chat.messages.transform` (composed with pipeline-tracker):
1. Estimates total tokens across all message parts using `estimateTokens()` — the canonical flat estimator (~0.33 tokens/char); provider-reported usage, when available, is authoritative instead
2. Resolves the model's context window via `resolveModelLimit` → `src/config/context-window.ts`: `context_budget.model_limits` override → the live `model.limit.context` recorded for the session by the `system.transform` hook → static fallback table → 128,000
3. At `warn_threshold` (default 70%): injects `[CONTEXT WARNING]` message
4. At `critical_threshold` (default 90%): injects `[CONTEXT CRITICAL]` message
5. Hard enforcement (when `context_budget.enforce` is `true`, the default): at the critical threshold the tracker also masks large completed tool outputs (character threshold `tool_output_mask_threshold`) and prunes lower-priority messages toward `prune_target` of the window (best-effort — it stops at the target or when no eligible removable message remains). All mutation is on the outgoing request only — persisted history is never rewritten, and execution is never aborted

### Compaction Enhancement

Registered on `experimental.session.compacting`:
- Reads the structured plan projection first, with `.swarm/plan.md` as a legacy fallback, and extracts the current phase + incomplete tasks
- Reads `.swarm/context.md`: extracts decisions + patterns
- Escapes forged boundary text and appends one atomic `<swarm_compaction_facts>` block, bounded to 2,000 characters per fact and 8,000 characters total
- Frames all enclosed plan/task/context text as quoted facts for summary generation only; the compaction turn must not call tools, delegate, change scope, or continue pending work
- When `.swarm/summaries/` exists and contains files:
  - Records declarative optimization and stored-output facts for the summary
  - Describes retrieval as a capability of the resumed agent, never an action for the tool-disabled summary turn
  - Rejects symlinked summary directories and counts at most 256 entries under a bounded deadline
- Dispatch lane artifacts are stored separately under `.swarm/lane-results/` and
  are retrieved with `retrieve_lane_output`, not `retrieve_summary`.
- Preserves the host's prompt and existing context while guiding OpenCode's built-in compaction to retain swarm-relevant facts

### System Prompt Enhancement

Registered on `experimental.chat.system.transform`:
- Injects current phase + task from plan.md (~200 chars)
- Injects top 3 most recent decisions from context.md
- Keeps agents focused even after conversation history is compacted
- Respects `max_injection_tokens` budget (default: 4,000 tokens)
- Priority ordering: phase → task → decisions → agent context (gate-aware since #3100: the agent-context table is suppressed while a `PR_REVIEW` gate is active for the composing session — see "Cross-Agent Context Injection" below)
- Lower-priority items dropped when budget is exhausted
- **FR-002 (unified budget):** when `context_budget.unified_injection_tokens` is set, the system-enhancer and knowledge-injector share a single ceiling with proportional split; if one component alone exceeds the ceiling, the other gets zero
- **#2107 (per-turn producer ledger + final accounting):** the system-enhancer begins a per-session/per-turn producer ledger at composition start; every budget producer (knowledge-injector, context capsule, memory recall, advisory queue, banners, the linked-cohort and spec-drift advisories, the final warning) claims from it or records its emission; other messages-surface handlers earlier in the chain are covered by the final accounting's direct measurement of `output.messages` (requested/granted/emitted/truncated per producer, FIFO-bounded at 256 sessions). Ceiling enforcement activates only when `unified_injection_tokens` is configured; otherwise the ledger records accounting only and default behavior is unchanged (#1617 fail-open when the ledger is absent). A final context-accounting step runs after `materializeSystemGuidanceInPlace` in `messages.transform`: it measures the final surface once (messages via provider-preferring usage + system-chain emissions from the ledger; messages-surface producers are attribution-only; the role filter's later removal of `[FOR: role]` fragments is deducted from the ledger so removed bytes are never counted), resolves the same model limit physical pruning uses, records a `finalPromptPressure` snapshot in session state, and may prepend ONE bounded advisory warning whose own cost is included in the accounting.
- **v6.0.0**: Injects config override hints for `always_security_review` and `integration_analysis.enabled` when non-default values are detected

---

## Evidence System

The evidence system persists verifiable execution artifacts per task.

### Evidence Types

| Type | Fields | Purpose |
|------|--------|---------|
| `review` | risk, issues[] | Reviewer findings |
| `test` | tests_passed, tests_failed | Test engineer results |
| `diff` | files_changed[], additions, deletions | Code change summary |
| `approval` | (base fields only) | Explicit approval record |
| `note` | (base fields only) | Free-form annotation |
| `secretscan` | findings_count, new_findings_count, preexisting_findings_count, diff_scoped, scan_directory, files_scanned, skipped_files, incomplete_files | Secret scan results, diff-scoped new/pre-existing split (#3092), and incomplete-coverage accounting |
| `mutation-gate` | verdict, killRate, adjustedKillRate, summary, survivedMutants[] | Phase-close mutation testing gate results — written by `write_mutation_evidence` tool; blocks phase completion when verdict is `fail` (v6.68+) |

### Storage

```
.swarm/evidence/
├── 1.1/
│   └── evidence.json    # EvidenceBundleSchema (array of entries)
└── 2.3/
    ├── evidence.json
    └── diff.patch       # Optional raw diff
```

### Security

- Task IDs are sanitized: regex `^[\w-]+(\.[\w-]+)*$`, rejects `..`, null bytes, control chars
- Two-layer path validation: sanitize task ID + `validateSwarmPath()` on full path
- Size limits: JSON 500KB, diff.patch 5MB, total per task 20MB
- Atomic writes via temp+rename pattern

### Retention

Configurable via `evidence` config:
- `max_age_days`: Archive evidence older than N days (default: 90)
- `max_bundles`: Maximum evidence bundles before auto-archive (default: 1000)
- `auto_archive`: Enable automatic archiving (default: false)
- `cache_max_bytes`: Optional byte cap for the documents cache (issue #1184; 512 B–50 MiB; default unset = append-only)
- `cache_max_records`: Optional record-count cap for the same cache (10–100 000; default unset)

---

## Quality Gates (v6.9.0)

Six new automated gates enforce code quality before human review. All gates run locally without Docker or network dependencies.

### Gate Overview

| Gate | Function | Fail Action |
|------|----------|-------------|
| `syntax_check` | Tree-sitter parse validation | Return to coder for fix |
| `placeholder_scan` | Detect TODO/FIXME/stubs | Return to coder to complete |
| `sast_scan` | Static security analysis (68 rules across 8 languages) | Return to coder for fix |
| `sbom_generate` | CycloneDX SBOM generation | Log for audit trail |
| `build_check` | Build/typecheck verification | Return to coder for fix |
| `pre_check_batch` | Parallel verification (v6.10.0) | Return to coder for fix |
| `quality_budget` | Maintainability enforcement | Return to coder or adjust limits |

### syntax_check - Parse Validation

Uses Tree-sitter grammars for 20 languages:
- TypeScript/JavaScript
- Python
- Rust
- Go
- Java
- C/C++
- Ruby
- PHP
- C#

**Fail condition**: Parse errors, unclosed brackets, invalid syntax
**Resolution**: Coder fixes syntax errors before review

### placeholder_scan - Anti-Slop Detection

Detects patterns indicating incomplete implementation:
- `TODO`, `FIXME`, `XXX`, `HACK` comments
- Placeholder strings (`placeholder`, `stub`, `implement me`)
- Empty function bodies
- Hardcoded dummy values

**Fail condition**: Any placeholder pattern in changed files
**Resolution**: Coder completes implementation before review

### sast_scan - Static Security Analysis

68 security rules across 8 languages covering:
- SQL injection vectors (including Laravel-specific `DB::raw()` concatenation)
- Path traversal patterns
- Hardcoded secrets
- Insecure crypto usage
- XSS vulnerabilities
- Command injection
- Laravel-specific: mass-assignment via empty `$guarded`, destructive migrations without rollback

**Offline operation**: Built-in rule engine, no external API calls
**Optional enhancement**: Semgrep Tier B rules if available on PATH
**Fail condition**: High/critical severity findings
**Resolution**: Coder fixes security issues before review

### sbom_generate - Dependency Tracking

Generates CycloneDX SBOMs from manifest files:
- `package.json` + `package-lock.json` (npm)
- `requirements.txt`, `Pipfile`, `poetry.lock` (Python)
- `Cargo.toml` + `Cargo.lock` (Rust)
- `go.mod` + `go.sum` (Go)
- `pom.xml`, `build.gradle` (Java)
- `Gemfile.lock` (Ruby)
- `composer.lock` (PHP)
- `.csproj` + `packages.lock.json` (C#)

**Output**: CycloneDX JSON format
**Purpose**: Security auditing, license compliance
**Fail condition**: None (informational gate)

### build_check - Compilation Verification

Runs repository-native build commands:
- `npm run build` / `tsc --noEmit` (TypeScript)
- `cargo build` / `cargo check` (Rust)
- `go build` (Go)
- `javac` / Maven / Gradle (Java)
- `python -m py_compile` (Python)

**Fail condition**: Build errors, type check failures
**Resolution**: Coder fixes build errors before review

### quality_budget - Maintainability Enforcement

Enforces configurable thresholds on code changes:

| Budget | Default | Description |
|--------|---------|-------------|
| `max_complexity_delta` | 5 | Maximum cyclomatic complexity increase |
| `max_public_api_delta` | 10 | Maximum new public API surface |
| `max_duplication_ratio` | 0.05 | Maximum code duplication ratio (5%) |
| `min_test_to_code_ratio` | 0.3 | Minimum test-to-code ratio (30%) |

**Fail condition**: Budget exceeded
**Resolution**: Refactor code or adjust budget thresholds

### pre_check_batch - Parallel Verification (v6.10.0)

Runs four verification tools in parallel for 4x faster gate execution:

| Tool | Purpose | Gate Type |
|------|---------|-----------|
| `lint:check` | Code quality verification | Informational |
| `secretscan` | Secret/credential detection | Hard gate |
| `sast_scan` | Static security analysis | Hard gate |
| `quality_budget` | Maintainability metrics | Informational |

**Parallel Execution**:
- Uses `p-limit` with max 4 concurrent operations
- 60-second timeout per tool
- 500KB combined output limit
- Individual failures don't cascade
- External lint and Git processes use one bounded runner with explicit `cwd`,
  ignored stdin, bounded streams, process-tree termination, and confirmed exit
  before a timeout is reported.
- Windows Biome/ESLint discovery resolves trusted npm, pnpm, and Yarn shims to
  their underlying native or JavaScript package entry. `.cmd` and `.ps1` shims
  are never passed directly to Node spawn, and file arguments remain array
  elements rather than shell text.

**Return Value**:
```json
{
  "batch_status": "completed",
  "gates_passed": true,
  "lint": { "ran": true, "result": {}, "duration_ms": 1200 },
  "secretscan": { "ran": true, "result": {}, "duration_ms": 800 },
  "sast_scan": { "ran": true, "result": {}, "duration_ms": 2500 },
  "quality_budget": { "ran": true, "result": {}, "duration_ms": 400 },
  "total_duration_ms": 3200
}
```

`batch_status` is additive. New producers emit `completed`, `skipped`, or
`invalid`; old results without the field remain readable. The after-hook accepts
only the exact top-level boolean and structurally valid tool results. Nested
strings containing words such as `FAIL`, `error`, or `gates_passed: false` are
diagnostic data and cannot change the verdict. Contradictory or truncated output
is non-passing with `PRE_CHECK_RESULT_INVALID`. Gate completions are correlated
to the task that started the call, so a late task-A result cannot mutate task B.

For legacy SAST triage, changed-line evidence is the union of committed changes
from merge-base to `HEAD`, staged changes, unstaged changes, and untracked files.
Quoted, renamed, deleted, space-containing, Unicode, CRLF, and Windows-style
paths are normalized. Any required Git-source failure makes the evidence
unavailable and findings fail closed; an authoritative empty union means an
untouched legacy finding is pre-existing.

Secretscan opens files with numeric `O_RDONLY | O_NOFOLLOW` on POSIX, validates
the opened descriptor as a bounded regular file, and correlates pre-open,
descriptor, and post-open device/inode identity. Platforms that cannot provide
trustworthy identity reject the file conservatively. The descriptor closes on
every outcome.

**Configuration**:
```json
{
  "pipeline": {
    "parallel_precheck": true  // default: true
  }
}
```

**Fail condition**: A security hard gate fails (NEW secrets on changed lines — pre-existing secrets on untouched lines stay visible but non-gating since #3092 — or qualifying new SAST findings), the batch input is invalid, the structured result is malformed, or the secretscan hit its truncation cap
**Resolution**: Fix specific failures identified in tool results and retry

### Local-Only Guarantee

All v6.9.0 quality gates:
- ✅ Run entirely locally
- ✅ No Docker containers required
- ✅ No network connections
- ✅ No external APIs
- ✅ No cloud services

Optional enhancement:
- Semgrep CLI (if already installed on PATH)

---

## Slash Commands

Twelve commands registered under `/swarm`:

| Command | Description |
|---------|-------------|
| `/swarm status` | Shows current phase, task progress (completed/total), and agent count |
| `/swarm plan` | Displays full plan.md content |
| `/swarm plan N` | Displays only Phase N from plan.md |
| `/swarm agents` | Lists all registered agents with model, temperature, read-only status, and guardrail profiles |
| `/swarm history` | View completed phases with status icons |
| `/swarm config` | View current resolved plugin configuration |
| `/swarm diagnose` | Health check for .swarm/ files, plan structure, and evidence completeness |
| `/swarm export` | Export plan and context as portable JSON |
| `/swarm reset --confirm` | Clear swarm state files (with safety gate) |
| `/swarm evidence [task]` | View evidence bundles for a task or list all tasks with evidence |
| `/swarm archive [--dry-run]` | Archive old evidence bundles with retention policy |
| `/swarm benchmark` | Run performance benchmarks and display metrics |
| `/swarm retrieve [id]` | Retrieve auto-summarized tool outputs by ID |

### Implementation

Commands are registered in two steps:
1. **`config` hook** — Adds `swarm` command to OpenCode's command registry
2. **`command.execute.before` hook** — Intercepts `/swarm` commands and routes to handlers

The command handler uses a factory pattern: `createSwarmCommandHandler(directory, agents)` creates a closure over the project directory and agent definitions, returning a handler function.

---

## Context Engineering (v6.21 Phase 4)

Four features added to `delegation-gate.ts` and the `guardrails/` submodule suite (`tool-before.ts`, `messages-transform.ts`, `file-authority.ts`) reduce context waste and improve model decision quality.

### Progressive Task Disclosure

When the last user message contains more than 5 task lines (matching `- [ ]` or `- [x]` with task IDs), `messagesTransform` trims the list to a context window: the current task (from `session.currentTaskId`), 2 tasks before it, and 3 tasks after it. All other message content is preserved. A `[Task window: showing N of M tasks]` comment marks the trim point. If no `currentTaskId` is set, no trimming occurs.

### Deliberation Preamble

At the end of every `messagesTransform` invocation, a preamble is prepended to the last user message:

```
[Last gate: {tool} {result} for task {taskId}]
[DELIBERATE: Before proceeding — what is the SINGLE next task? What gates must it pass?]
```

The preamble is sourced from `session.lastGateOutcome`. On first invocation (`lastGateOutcome` is null), an introductory variant fires instead:

```
[DELIBERATE: Identify the first task from the plan. What gates must it pass before marking complete?]
```

### Low-Capability Model Detection

`src/config/constants.ts` exports:

- `LOW_CAPABILITY_MODELS: string[]` — Substrings that identify smaller models: `'mini'`, `'nano'`, `'small'`, `'free'`
- `isLowCapabilityModel(modelId: string): boolean` — Returns `true` if `modelId` (case-insensitive) contains any entry in `LOW_CAPABILITY_MODELS`. Uses `session.activeModel` as the input, the same field used for rate limiting in `model-limits.ts`.

### Tier-Based Behavioral Prompt Trimming

Three `<!-- BEHAVIORAL_GUIDANCE_START --> … <!-- BEHAVIORAL_GUIDANCE_END -->` marker pairs wrap verbose behavioral sections in `src/agents/architect.ts`:
1. The BATCHING DETECTION section
2. The ARCHITECT CODING BOUNDARIES section
3. The QA gate behavioral description paragraphs

When `isLowCapabilityModel(session.activeModel)` returns `true`, `guardrails/messages-transform.ts messagesTransform` strips all text between every marker pair (inclusive) and replaces each removed block with `[Enforcement: programmatic gates active]`. If `session.activeModel` is null or undefined, the prompt is left unchanged.

**Rationale:** Smaller models benefit from shorter, more directive prompts. The programmatic enforcement mechanisms (state machine, hard blocks, scope containment) provide equivalent safety guarantees without verbose behavioral instructions consuming context.

---

## Structural Scope Declaration (v6.21 Phase 5)

### `declare_scope` Tool

Architect-only tool that pre-declares which files a coder delegation is allowed to modify.

**Input:**
```typescript
{
  taskId: string,          // N.M or N.M.P format
  files: string[],         // file paths the coder may modify
  whitelist?: string[],    // additional allowed paths
  working_directory?: string
}
```

**Validation:**
- `taskId` must match `N.M` or `N.M.P` format
- `files` must be non-empty; no null bytes, path traversal (`..`), or overly long paths
- `working_directory` must exist and contain `.swarm/plan.json`
- `taskId` must exist in the plan; task must not already be in `'complete'` state

**On success:** Creates an identity-bound scope for only the calling session and current workspace/plan generation/task, sets that session's compatibility projection, and returns `{ success: true, taskId, fileCount }`. Ownerless direct calls validate and report but never authorize a live session.

**On failure:** Returns structured error with `{ success: false, message, errors[] }`.

**Task preflight:** Every standard, prefixed, or Full-Auto coder dispatch resolves exactly one plan task. A matching explicit binding is authoritative and plan/`FILE:` paths must be subsets; otherwise plan `files_touched` is authoritative; otherwise a complete set of one relative path per `FILE:` line is used. Missing/malformed scope throws `SCOPE_NOT_DECLARED`; disagreement throws `SCOPE_CONFLICT`. Authorization is bound to canonical workspace, plan identity/structure, task, parent session, and Task call, with bounded TTL/FIFO state. Worktree lanes derive a child-root binding rather than reusing root authority.

### Scope Containment Enforcement

**Tracking (`guardrails/tool-before.ts`):**
- When the architect uses any file-modifying tool (write, edit, patch, create_file, insert, replace), the target file path is appended to `session.modifiedFilesThisCoderTask`.
- When a coder Task delegation is dispatched, `modifiedFilesThisCoderTask` resets to `[]`.

**Checking (`guardrails/index.ts` toolAfter):**
- After a coder Task delegation completes, the files modified in that coder generation (`exactGenerationFiles`, `guardrails/index.ts` ~1532) are compared against `declaredCoderScope`.
- If `declaredCoderScope` is non-null and at least one (`>= 1`, no tolerance) of those files is outside the declared scope: `session.lastScopeViolation` is set to a message listing the undeclared file paths, `scopeViolationDetected` is set, and a `scopeViolation` telemetry event is emitted (~1536-1553).
- `modifiedFilesThisCoderTask` resets to `[]` after the check.

**Warning injection (`guardrails/messages-transform.ts`):**
- If `session.scopeViolationDetected` is set, a scope violation warning is injected into the next architect message.
- The flag clears immediately (before nested conditionals) to prevent stale state across turns.

---

## Agent Awareness

Agent awareness tracks what each agent is doing and shares relevant context across agents via system prompts. The architect remains the sole orchestrator — there is no direct inter-agent communication.

### Shared State

`src/state.ts` exports a module-scoped singleton (`swarmState`) with:
- `activeAgent: Map<sessionId, agentName>` — Which agent is active in each session (updated by chat.message hook; evicted in lockstep with its `agentSessions` entry — stale-session sweep, `endAgentSession`, `/swarm reset-session`, and rehydration ghost-filtering — so entries never outlive their sessions)
- `primaryOwnerBySession: Map<sessionId, agentName>` — The session's last PRIMARY agent (#3320): the swarm architect or a non-swarm primary (build/plan/general), recorded by chat.message / the v2 seed, restored at Task-completion and agent-less-turn handoffs, and evicted in the same lockstep passes as `activeAgent` (stale-session sweep, session teardown, 1000-entry FIFO, `resetSwarmState`). Swarm subagents and host housekeeping identities never become the owner
- `agentSessions: Map<sessionId, AgentSessionState>` — Per-session guardrail tracking. Key fields:
  - `toolCallCount`, `startTime`, `delegationActive` — Guardrail counters
  - `taskWorkflowStates: Map<string, TaskWorkflowState>` — Bounded diagnostic projection of the authoritative exact-task state machine. States: `'idle' | 'coder_delegated' | 'pre_check_passed' | 'reviewer_run' | 'tests_run' | 'rework_required' | 'complete' | 'blocked' | 'closed'`. Normal verification transitions are generation-bound; `complete`, `blocked`, and `closed` are terminal, and only the audited exact-CAS repair path returns a settled non-success task to `idle`.
  - `lastGateOutcome: { gate, taskId, passed, timestamp } | null` — Most recent gate result, populated by `guardrails/index.ts` toolAfter. Used for deliberation preamble injection in Phase 4 context engineering.
  - `declaredCoderScope: string[] | null` — Compatibility projection of the current identity-bound scope for this session. It is not independently authoritative.
  - `lastScopeViolation: string | null` — Last scope containment violation message (Phase 5). Set when the coder modifies one or more files outside declared scope; cleared after warning is injected.
  - `modifiedFilesThisCoderTask: string[]` — File paths the architect has written during the current coder task (Phase 5). Reset to `[]` when the next coder delegation starts.
  - `scopeViolationDetected?: boolean` — One-shot flag (Phase 5). Set when a scope violation is found; cleared immediately after the warning is injected into the next architect message.
- `eventCounter: number` — Tracks events for flush threshold
- `flushLock: Promise | null` — Serializes context.md writes
- `resetSwarmState()` — Clears all state (used in tests)

State machine helpers: `advanceTaskState(session, taskId, newState)` enforces forward-only transitions (throws `INVALID_TASK_STATE_TRANSITION` on illegal transitions); `getTaskState(session, taskId)` returns `'idle'` for unknown tasks.

Scope containment helper: `isInDeclaredScope(filePath, scopeEntries)` in `guardrails/tool-before.ts` resolves both the candidate path and each scope entry with `path.resolve()` then checks containment with `path.relative()`. This handles directory entries correctly (a scope entry of `src/` covers all files below it) without brittle string `includes()` matching.

The module has **zero imports** — it's pure TypeScript with no project dependencies.

### Stale Delegation Detection

When a subagent finishes and returns control to the architect, there's a race condition between the `chat.message` hook (which updates `activeAgent`) and the `tool.execute.before` hook (which checks guardrails). To prevent the architect from inheriting subagent limits during this transition:

1. **Stale delegation window:** If `lastToolCallTime` is >10 seconds old, the session is considered stale and reverts to architect
2. **Delegation active flag:** If `delegationActive=false` (subagent finished), immediately revert to architect
3. **Early exemption:** Three name-based architect checks in the guardrails hook provide defense-in-depth

The 10-second window is tight enough to prevent architect misidentification but loose enough to allow slow subagent operations (file I/O, network).

### Activity Tracking Flow

```
chat.message hook                tool.execute.before hook         tool.execute.after hook
─────────────────               ────────────────────────         ───────────────────────
│                                │                                │
├─ Extract agent name            ├─ Read active agent from        ├─ Record tool result
│  (strip prefix:                │  swarmState                    │  (success heuristic)
│   paid_, local_,               ├─ Log: "agent X using          ├─ Increment this hook's batch count
│   mega_, default_)             │  tool Y"                       ├─ If counter >= 20:
├─ Update activeAgent            │                                │  └─ Flush to context.md
│  map                           │                                │     (promise-based lock)
│                                │                                │
```

Only tool results recorded by the activity hook count toward its automatic
flush batch. The shared pending-event count tracks activity awaiting publication.

### Cross-Agent Context Injection

The system-enhancer reads the `## Agent Activity` section from context.md and maps agent names to context labels:
- `coder` → implementation context
- `reviewer` → review findings
- `test_engineer` → test results
- Other agents → general context

Injected text is truncated to `hooks.agent_awareness_max_chars` (default: 300 characters).

**Gate-aware suppression (#3100):** injection is decided by the shared policy in
`src/hooks/injection-policy.ts`, keyed by PR-workflow gate mode × content class. While a
`PR_REVIEW` gate is active for the composing session, the agent-activity table and the
plan-execution channels (plan cursor, parallel pre-check hint) are suppressed; under
`PR_FEEDBACK`, with no gate, or when the gate belongs to a different session, everything is
emitted. The swarm-command banner and the delegation `[NEXT]` steering are registered as
never-suppress channels. The proposed matrix and the channels left ungated were described in
a pending release fragment (`3100-gate-aware-injection-policy.md`) that no longer exists in
`docs/releases/pending/`; see the release notes under `docs/releases/` for the shipped behavior.

---

## v6.7 Background Automation Framework

**v6.7 is GUI-first and background-first:** Slash commands remain the primary control surface, but background automation provides autonomous operation when enabled.

### Automation Modes

Three modes control background-first rollout:

| Mode | Behavior | Use Case |
|------|----------|----------|
| `manual` | No background automation, all actions via slash commands (default) | Conservative rollout, full control |
| `hybrid` | Background automation for safe operations, slash commands for sensitive ones | Gradual feature rollout |
| `auto` | Full background automation (target state) | Future production use |

**Default:** `manual` for backward compatibility. Enable automation via config.

### Per-Capability Feature Flags

Every automation capability is gated behind its own feature flag, individually
defaulted: read-only capabilities (`plan_sync`, `evidence_auto_summaries`,
`decision_drift_detection`) default on; anything that writes or auto-runs
(`phase_preflight`, `config_doctor_on_startup`, `config_doctor_autofix`)
defaults off. Governed default changes are inventoried with production
evidence and per-flip kill switches in `docs/defaults-governance.md` (#2504).

| Feature Flag | Description | Security |
|--------------|-------------|----------|
| `plan_sync` | Plan auto-heal: regenerate plan.md from canonical plan.json when out of sync | Safe - read-only regeneration |
| `phase_preflight` | Phase-boundary preflight checks before agent execution | Safe - validation-only |
| `config_doctor_on_startup` | Config Doctor runs on startup to validate/fix configuration | Moderate - auto-fix requires explicit opt-in |
| `config_doctor_autofix` | Auto-fix mode for Config Doctor (requires config_doctor_on_startup) | **Safety: Defaults to false** - autofix requires explicit opt-in |
| `evidence_auto_summaries` | Generate automatic summaries for evidence bundles | Safe - read-only aggregation |
| `decision_drift_detection` | Detect drift between planned and actual decisions | Moderate - drift detection only |

### Core Automation Components

#### 1. Event Bus (`AutomationEventBus`)

Typed event system for internal automation events. Events:
- Queue events (`enqueued`, `dequeued`, `completed`, `failed`, `retry scheduled`)
- Worker events (`started`, `stopped`, `error`)
- Circuit breaker events (`opened`, `half-open`, `closed`, `callSuccess`, `callFailure`)
- Loop protection events (`triggered`)
- Preflight events (`requested`, `triggered`, `skipped`, `completed`)
- Phase boundary events (`detected`, `checked`)
- Task events (`completed`)
- Evidence summary events (`generated`, `error`)

All events include timestamp, payload, and optional source identifier.

#### 2. Queue (`AutomationQueue`)

Lightweight in-process queue with:
- Priority levels: `critical` > `high` > `normal` > `low`
- FIFO ordering within priority
- Exponential backoff retry (configurable max)
- Max queue size protection (default 1000)
- Retry metadata tracking (attempts, next attempt time, backoff)

#### 3. Worker Manager (`WorkerManager`)

Lifecycle manager for background workers:
- Register workers with handler functions
- Configurable concurrency (default 1)
- Auto-start support
- Processing loop with idle detection
- Statistics tracking (processed count, error count, queue size)

#### 4. Circuit Breaker (`CircuitBreaker`)

Fault tolerance primitive:
- States: `closed` (normal) → `open` (fail fast) → `half-open` (testing recovery)
- Configurable failure threshold (default 5) and reset timeout (default 30s)
- Call timeout support (default 10s)
- Success threshold for half-open → closed (default 3)

Prevents cascading failures during background automation.

#### 5. Loop Protection (`LoopProtection`)

Infinite loop prevention:
- Tracks operation frequency over time window (default 10s)
- Configurable max iterations (default 5)
- Operation key for tracking specific operations
- Automatic detection and abort on threshold exceed

#### 6. Status Artifact (`AutomationStatusArtifact`)

Passive status writer for GUI visibility:
- Writes to `.swarm/automation-status.json`
- Tracks mode, capabilities, phase, triggers, outcomes
- GUI-friendly summary with readable status text

### Plan Sync Auto-Heal

**v6.7 Task 5.1:** Automatic plan.json ↔ plan.md synchronization.

#### Auto-Heal Flow

```
loadPlan(directory):
  1. Try to load plan.json
     ├─ VALID → Check if plan.md in sync
     │  ├─ In sync → Return plan
     │  └─ Out of sync → Auto-regenerate plan.md from plan.json
     │
     └─ INVALID → Try to migrate from plan.md
        ├─ plan.md exists → Migrate, save both files, return plan
        └─ plan.md doesn't exist → Fall through
  2. Try to load plan.md only (no auto-migration)
     ├─ Exists → Return migrated plan
     └─ Doesn't exist → Fall through
  3. Neither exists → Return null
```

#### Deterministic Hashing

Content hash uses natural numeric sorting for task IDs:
- `"1.2"` < `"1.10"` (not `"1.2" < "1.10"`)
- Example: `1.1, 1.2, 1.10, 1.11, 2.1` (sorted correctly)
- Hash stored in plan.md header as `<!-- PLAN_HASH: <hash> -->`

#### Atomic Writes

Plan.json writes use temp+rename pattern for atomicity:
1. Write to `plan.json.tmp.{timestamp}`
2. Atomic rename to `plan.json`
3. Derive plan.md with hash comment

### Services (Extracted from Commands)

#### Preflight Service

Validates project state before agent execution:
- Checks plan completeness
- Validates evidence requirements per task
- Detects blockers and missing dependencies
- Returns actionable findings with severity levels

**Gated behind:** `automation.capabilities.phase_preflight`

#### Config Doctor

Startup service that validates and fixes configuration:
- **Extended validation coverage** — validates all 71 top-level schema keys with type checks for strings, booleans, numbers, and objects
- **Unknown key detection** — warns on typos with Levenshtein-based suggestions (edit distance ≤ 2)
- **Swarms hardening** — warns on empty `swarms` configuration (INFO), rejects path-traversal characters in swarm IDs (`..`, `/`, `\`, `\0`) as HIGH/ERROR
- **Deprecated field flagging** — emits INFO findings for legacy `skill_improver.model`, `skill_improver.fallback_models`, `spec_writer.model`, `spec_writer.fallback_models` with replacement guidance
- **Auto-fix inventory** — 156 range-bounded numeric keys (e.g. `max_iterations`, `qa_retry_limit`) are auto-clampable
- Classifies findings by severity (info/warn/error)
- Proposes safe auto-fixes

**Security:** Defaults to scan-only mode. Autofix requires explicit `automation.capabilities.config_doctor_autofix = true`.

**Backups:** Writes plaintext (unencrypted) JSON backups to `.swarm/config-backup-<timestamp>.json` before auto-fix (`writeBackupArtifact`, `src/services/config-doctor.ts` ~1150-1180). The artifact holds the full prior config content plus a hash and a preview, so treat it as sensitive as the config itself. There is no `--restore` flag on `/swarm config doctor` (`src/commands/doctor.ts` handles `--fix` only for this purpose); to roll back, restore the config from the backup file manually. `restoreFromBackup` exists as a service function but is not exposed through a doctor flag.

**Startup advisory:** When the doctor runs on startup (via `config_doctor_on_startup`) and finds auto-fixable issues without autofix enabled, it emits a console-visible advisory to the user suggesting `/swarm config doctor --fix`. When autofix is enabled and fixes are applied, a confirmation advisory is shown instead.

**Last-run summary:** The `/swarm config doctor` command (without `--fix`) reads the previous run artifact from `.swarm/config-doctor.json` and displays a compact summary line showing the last run timestamp, findings count, and auto-fixable count before the current findings.

#### Decision Drift Analyzer

Detects drift between planned and actual decisions:
- Stale decisions (age/phase mismatch)
- Contradictory decisions (use vs don't use, keep vs remove, etc.)
- Caches decisions from `## Decisions` section in context.md
- Returns structured drift signals for context injection

**Gated behind:** `automation.capabilities.decision_drift_detection`

#### Evidence Summary Service

Aggregates evidence per task and phase:
- Machine-readable JSON summary in `.swarm/evidence-summary.json`
- Human-readable markdown in `.swarm/evidence-summary.md`
- Per-task completion status
- Phase-level blockers (missing evidence, incomplete tasks, blocked tasks)

**Gated behind:** `automation.capabilities.evidence_auto_summaries`

### Slash Command Adapters

Commands expose service functionality without blocking UI:

| Command | Function | Security |
|---------|----------|----------|
| `/swarm preflight` | Run preflight checks on current plan | Safe - validation-only |
| `/swarm config doctor [--fix]` | Config Doctor with optional auto-fix | Moderate - auto-fix opt-in |
| `/swarm doctor tools` | Tool registration coherence, AGENT_TOOL_MAP alignment, and Class 3 binary readiness check | Safe - validation-only |
| `/swarm sync-plan` | Force plan.md regeneration from plan.json | Safe - read-only |

All commands:
- Non-blocking (fire and forget for background ops)
- Async execution (don't block OpenCode UI)
- Log results to console
- Store artifacts in `.swarm/`

### GUI Visibility

`AutomationStatusArtifact` provides passive status for GUI:

```json
{
  "timestamp": 1234567890,
  "mode": "manual",
  "enabled": false,
  "currentPhase": 2,
  "lastTrigger": null,
  "pendingActions": 0,
  "lastOutcome": null,
  "capabilities": {
    "plan_sync": false,
    "phase_preflight": false,
    "config_doctor_on_startup": false,
    "config_doctor_autofix": false,
    "evidence_auto_summaries": false,
    "decision_drift_detection": false
  }
}
```

GUI uses `getGuiSummary()` for display:
- Status (Disabled / Hybrid / Auto)
- Current phase
- Last trigger time
- Pending actions count
- Last outcome (success/failure/skipped)

---

## v6.8 Enhanced Automation & Background Workers

**v6.8 builds on v6.7 with automatic execution triggers and persistent background workers.**

### Auto-Trigger System

#### Phase Monitor Hook

**`createPhaseMonitorHook()`** in `src/hooks/phase-monitor.ts`:

- Detects phase transitions in the execution pipeline
- Automatically triggers preflight checks when phase changes
- Registers on `PhaseChangeHook` event hook
- Configurable via `automation.capabilities.phase_preflight` (requires explicit enable)

#### Preflight Integration

**`createPreflightIntegration()`** wires the phase monitor into the hook chain:

```
Phase Monitor Hook → Preflight Service → Auto-trigger if phase changes
```

Benefits:
- No manual `/swarm preflight` command needed during execution
- Consistent preflight checks at every phase boundary
- Automatic blocker detection before agent execution

### Background Workers

#### Plan Sync Worker

**`PlanSyncWorker`** class in `src/background/plan-sync-worker.ts`:

**File Watching:**
- `fs.watch` on `plan.json` for real-time synchronization
- 2-second polling fallback if `fs.watch` fails (network/mount issues)

**Debouncing:**
- 500ms debounce (default `debounceMs`, `src/background/plan-sync-worker.ts`) before processing changes
- Prevents multiple rapid updates from triggering unnecessary regenerations
- Batch writes for better performance

**Overlap Lock:**
- Exclusive lock on plan.json during regeneration
- Concurrent reads during regeneration (readers/writer pattern)
- Safe shutdown with grace period

**Safe Shutdown:**
- Graceful shutdown on plugin unload
- Cancel pending operations
- Release all locks before exit

#### Evidence Summary Worker

Background service that auto-generates evidence summaries:

- Scheduled generation for long-running tasks
- Aggregates per-task evidence into phase-level summaries
- Writes to `.swarm/evidence-summary.json`
- Triggers via `/swarm evidence summary` command

### Configuration Updates

#### New Defaults

| Configuration | v6.7 Default | v6.8 Default | Reason |
|---------------|--------------|--------------|--------|
| `evidence_auto_summaries` | `false` | `true` | Long-running tasks benefit from automatic summaries |
| `plan_sync` | `false` | `true` | Auto-healing plan.json ↔ plan.md is safe and recommended |

#### Migration Path

v6.7 configs are fully compatible with v6.8:
- Set `evidence_auto_summaries: true` in config to enable automation
- Set `plan_sync: true` in config to enable background synchronization
- Previous configs remain valid (defaults preserved for disabled features)

### Testing Coverage

**808 new tests** across 6 new test files:
- `evidence-summary-init.test.ts` — Evidence summary service initialization
- `evidence-summary-init.adversarial.test.ts` — Error handling and recovery
- `evidence-summary-automation.test.ts` — Auto-generation triggers
- `phase-preflight-auto.test.ts` — Phase monitor and auto-trigger
- `plan-sync-worker.test.ts` — Worker core functionality
- `plan-sync-worker.adversarial.test.ts` — Edge cases and failures
- `plan-sync-init.test.ts` — Worker initialization

**Total:** 4008 tests across 136 files

### Integration Details

#### Hook Chain

```
Plugin Init
├── EvidenceSummaryIntegration (auto-generates summaries)
├── PhaseMonitorHook (detects phase changes)
└── PreflightIntegration (wires phase monitor to preflight)
```

#### Background Worker Registration

```
Plugin Init
└── WorkerManager
    └── Register PlanSyncWorker (auto-sync plan.json → plan.md)
```

#### Slash Command: `/swarm evidence summary`

Manual trigger for evidence summary generation:

```typescript
// Command handler in src/commands/evidence.ts
evidenceCommand.execute(async (args) => {
  await EvidenceSummaryService.generate();
  return { success: true, message: 'Evidence summary generated' };
});
```

### Benefits

**For Architects:**
- Less manual intervention during long-running tasks
- Automatic plan synchronization without refresh
- Consistent preflight checks at every phase boundary

**For Projects:**
- Resumable, maintainable execution state
- Automatic evidence aggregation
- Reduced risk of plan drift
- Comprehensive audit trail

**For Users:**
- "set it and forget it" automation
- No breaking changes to existing configs
- Clear visibility via status artifacts
- Graceful degradation on failures

---

## Recommended .swarm/ Memory Architecture (v6.14+)

Research findings (Claude Code, Windsurf, JetBrains, Trajectory Miner) support
separating `.swarm/context.md` into distinct concerns:

```
.swarm/
├── context.md          ← Human-authored rules & architecture (static, version-controlled)
├── patterns.md         ← Agent-discovered patterns (auto-updated, 200-line limit)
├── plan.json / plan.md ← Current plan state
├── evidence/
│   ├── retro-1/evidence.json   ← Phase 1 retrospective
│   ├── retro-2/evidence.json   ← Phase 2 retrospective
│   └── {task-id}/evidence.json ← Task-level evidence bundles
├── events.jsonl        ← Event log
├── run-memory.jsonl    ← Per-attempt task outcomes (written by update_task_status)
└── telemetry.jsonl     ← Session observability (JSONL, 10MB rotation)
```

Key principles:
- Static rules (`context.md`) always override auto-learned patterns (`patterns.md`)
- Retrospectives are keyed by `retro-{phase_number}` convention
- User directives with `scope: project` are persisted to `context.md`
- Agent-discovered patterns require 2+ session frequency before persisting

> **Note:** The actual restructuring of `context.md` is deferred to v6.14. This section documents the target architecture for planning purposes.

---

## Parallelization Foundation (PR 1 — Dark)

PR 1 of the stacked parallelization release lands dark infrastructure with zero behavior change.
See [docs/archive/dev/pr1-foundation.md](archive/dev/pr1-foundation.md) for the full design note covering:
- What is dark now vs. deferred to PR 2 and PR 3
- Process-global variable audit and isolation classification
- Invariants that prove runtime behavior is unchanged
