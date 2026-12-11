/**
 * Tool METADATA - the single source of truth for every tool's name, description,
 * and default agents. Handler wiring lives in ./manifest.ts.
 *
 * This module imports NO tool handler modules. That is deliberate: constants.ts
 * and tool-names.ts (and a few tool modules, e.g. completion-verify) derive from
 * here, and they are transitively imported by tool modules. If this file imported
 * the handler-bearing manifest, every constants.ts consumer would pull all 82 tool
 * modules and form an init cycle (#507 CI finding). Keeping metadata handler-free
 * makes the module graph acyclic.
 *
 * Cross-checked with ./manifest.ts: that file registers handlers via
 * `defineHandlers<T extends Record<ToolName, () => ToolDefinition>>` with
 * `ToolName = keyof typeof TOOL_METADATA`, so adding a tool here without wiring a
 * handler there (or vice versa) is a COMPILE error - the dead-tools bug class
 * stays impossible.
 */
import { type AgentName, ALL_AGENT_NAMES } from '../config/agent-names';

/** A tool's registration metadata. All fields required so a missing one is a compile error. */
export interface ToolMeta {
	/** Human-readable description surfaced to agents (TOOL_DESCRIPTIONS). */
	description: string;
	/** Agents granted this tool by default (inverted into AGENT_TOOL_MAP). Empty = overlay-only. */
	agents: AgentName[];
	/** Explicit PR-workflow capability. Omitted tools remain fail-closed. */
	prWorkflow?: {
		modes: Array<'PR_REVIEW' | 'PR_FEEDBACK'>;
		capability: 'observe' | 'validate';
	};
}

/**
 * The registry metadata. Keys are the canonical tool names; `ToolName` derives
 * from them (the keys ARE the name set).
 */
export const TOOL_METADATA = {
	diff: {
		description: 'structured git diff with contract change detection',
		agents: [
			'architect',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
			'coder',
			'test_engineer',
		],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	diff_summary: {
		description:
			'filter classified AST changes by category, risk level, or file for reviewer drill-down',
		agents: [
			'architect',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
		],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	syntax_check: {
		description:
			'check syntax of source files using tree-sitter parsers across multiple languages, returning per-file errors',
		agents: ['architect', 'coder', 'test_engineer'],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	placeholder_scan: {
		description: 'todo and FIXME comment detection',
		agents: ['architect', 'reviewer', 'critic_finding_validator'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	imports: {
		description:
			'find all consumers that import from a given file — use before refactoring shared modules to avoid breaking unseen dependents',
		agents: [
			'architect',
			'sme',
			'researcher',
			'docs',
			'docs_design',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'coder',
			'test_engineer',
		],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	lint: {
		description:
			'run project linter in check or fix mode; supports biome, eslint, ruff, clippy, and more, returns structured results',
		agents: ['architect', 'reviewer', 'critic_finding_validator', 'coder'],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	secretscan: {
		description:
			'scan for secrets (API keys, tokens, passwords) via regex and entropy; returns redacted previews, excludes common dirs',
		agents: [
			'architect',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
		],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	sast_scan: {
		description: 'static analysis security scan',
		agents: [
			'architect',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
		],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	build_check: {
		description:
			'discover and run build, typecheck, and test commands for various project ecosystems in the working directory',
		agents: ['architect', 'coder', 'test_engineer'],
	},
	pre_check_batch: {
		description:
			'parallel verification: lint:check + secretscan + sast_scan + quality_budget',
		agents: ['architect', 'reviewer', 'critic_finding_validator'],
	},
	quality_budget: {
		description: 'code quality budget check',
		agents: ['architect'],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	symbols: {
		description:
			'extract exported symbols (functions, classes, interfaces, types) from source files; supports TypeScript, JavaScript, Python, Rust, Go, Dart, Ruby, PHP, and Java',
		agents: [
			'architect',
			'sme',
			'researcher',
			'docs',
			'docs_design',
			'designer',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'spec_writer',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'coder',
			'test_engineer',
		],
	},
	complexity_hotspots: {
		description: 'git churn × complexity risk map',
		agents: [
			'architect',
			'sme',
			'researcher',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'critic_oversight',
			'explorer',
			'test_engineer',
		],
	},
	schema_drift: {
		description: 'OpenAPI spec vs route drift',
		agents: ['architect', 'sme', 'researcher', 'docs', 'explorer'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	todo_extract: {
		description:
			'structured TODO/FIXME extraction; with task_id, records the high-priority count as todo_scan gate evidence',
		agents: ['architect', 'researcher', 'docs', 'explorer', 'coder'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	evidence_check: {
		description: 'verify task evidence completeness',
		agents: ['architect', 'critic_oversight'],
	},
	check_gate_status: {
		description: 'check the gate status of a specific task',
		agents: ['architect', 'critic_oversight'],
	},
	// #2968/#2970: placed AFTER check_gate_status — the evidence_check →
	// check_gate_status adjacency in TOOL_NAMES is a pinned ordering invariant
	// (tests/unit/tools/tool-names.adversarial.test.ts).
	// The agents list below is an INTENT statement (who should emit receipts).
	// The receipt command's toolPolicy:'agent' (src/commands/registry.ts)
	// intentionally keeps invocation reachable by every agent, coder included:
	// receipt content derives solely from durable state plus emitter
	// constants, so the call path cannot forge what a receipt attests
	// (PR #3550 disposition, critic-reviewed; task-arm outcome fidelity is
	// tracked separately at issue #3560). Do not align the two surfaces
	// without first deciding emitter authority and the out-of-band report
	// anchor — see the paired registry.ts comment.
	receipt: {
		description:
			'emit a portable verification receipt (JSON + Markdown) recording the durably recorded gate outcomes for a task or phase, with content hashes and snapshot hashes; export writes a self-contained bundle under .swarm/plan-export/ and --verify re-checks every recorded hash in a bundle on any machine, exiting nonzero on any mismatch',
		agents: ['architect', 'reviewer', 'critic_finding_validator'],
	},
	completion_verify: {
		description: 'verify completed tasks have required evidence',
		agents: ['architect', 'critic_oversight'],
	},
	complete_pr_workflow: {
		description:
			'validate terminal PR workflow evidence and clear its durable session gate',
		agents: ['architect'],
	},
	abort_pr_workflow: {
		description:
			'abort an unrecoverable PR_REVIEW/PR_FEEDBACK mechanical gate and clear its durable session state',
		agents: ['architect'],
	},
	authorize_pr_review_reentry: {
		description:
			'issue a one-use, identity-bound reviewer/test_engineer re-entry authorization for the active PR_REVIEW workflow (issue #2383)',
		agents: ['architect'],
	},
	submit_pr_review_result: {
		description:
			'submit one child-bound typed result for an active PR-review base or micro discovery lane',
		agents: [],
		prWorkflow: { modes: ['PR_REVIEW'], capability: 'validate' },
	},
	approve_plan_critic: {
		description:
			'record a MANUAL plan_critic_gate approval snapshot to unblock the ratchet-tighter critic_pre_plan execution gate when the critic already returned APPROVED but the mechanical recorder failed to persist it (issue #2012), or as the sanctioned recovery for a bookkeeping-grade hashed-field repair under the critic-gate PLAN FREEZE rule (the reason must state which case applies)',
		agents: ['architect'],
	},
	approve_retry_sounding_board: {
		description:
			'record a MANUAL critic_sounding_board gate entry to unblock the coder retry circuit-breaker gate when the sounding board returned APPROVED but the mechanical recorder missed it (issue #2703)',
		agents: ['architect'],
	},
	recover_rework_task: {
		description:
			'recover a task wedged at rework_required when the reviewer/test_engineer verdict did not require a code change: write a supervised stage_a_passed so those gates can be re-dispatched without re-running the coder (issue #2755)',
		agents: ['architect'],
	},
	recover_stage_a_task: {
		description:
			'recover a task wedged in the settlement-backed Stage A deadlock — workflow at idle/blocked while a COMMITTED accepted coder settlement and green post-settlement pre-check proof justify Stage A: write a settlement-backed stage_a_passed so reviewer/test_engineer can be dispatched, without re-running the coder (issue #2828)',
		agents: ['architect'],
	},
	prepare_pr_workflow_checkout: {
		description:
			'prepare an auditable PR workflow checkout or restore its exact original branch/HEAD and preserved stash after terminal cleanup',
		agents: ['architect'],
	},
	prune_communication_log: {
		description:
			'maintain the swarm communication debug log lifecycle: report the AI-release worklist, or remove one closed-but-unproven incident entry with an audited reason (closed incidents whose tasks are durably complete are pruned automatically)',
		agents: ['architect'],
	},
	invalidate_pr_feedback_publication: {
		description:
			'invalidate the armed PR_FEEDBACK publication generation so approved content can change, superseding every content-dependent approval and reopening the exact scoped rework + fresh-review path (issue #2108)',
		agents: ['architect'],
	},
	record_implementation_review: {
		description:
			'record fresh-context reviewer + critic APPROVE verdicts for the implementation diff so the /swarm issue --trace workflow can satisfy its review gate before commit-pr handoff',
		agents: ['architect'],
	},
	record_issue_publication: {
		description:
			'record a publication receipt so the /swarm issue --trace workflow reaches its terminal published state after the PR is created/updated',
		agents: ['architect'],
	},
	record_issue_reproduction: {
		description:
			'record the reproduction outcome for the current traced issue so the /swarm issue --trace workflow can satisfy its reproduction gate and transition to PLAN',
		agents: ['architect'],
	},
	record_recurrence_sweep: {
		description:
			'record the recurrence sweep (defect class, predicates, hit dispositions, guardrail proof, related-problems results) so the /swarm issue --trace workflow can satisfy its recurrence gate before commit-pr handoff',
		agents: ['architect'],
	},
	record_branch_freshness: {
		description:
			'record the Phase 0 branch-freshness outcome (synced / behind:<n> / fetch-failed:<reason> plus optional user override) so the /swarm issue --trace workflow can pass its freshness gate before transitioning to PLAN (issue #2564)',
		agents: ['architect'],
	},
	record_trace_validation: {
		description:
			'record one per-phase trace-check.sh validator outcome (phase, pass/fail, reviewedCommit, treeId) so the /swarm issue --trace workflow can satisfy its validator-receipt gate before commit-pr handoff (issue #2564)',
		agents: ['architect'],
	},
	record_merge_approval: {
		description:
			'record the human merge approval bound to the exact PR head SHA so the /swarm issue --trace workflow reaches its terminal merge_approval_recorded state — recorded for audit only, never certified or driven by the plugin (issue #2564)',
		agents: ['architect'],
	},
	rebind_pr_feedback_head: {
		description:
			'rebind a PR_FEEDBACK workflow to a new verified remote PR head after merge/rebase/conflict repair, invalidating ancestry-bound receipts so the mechanical ladder re-runs',
		agents: ['architect'],
	},
	run_pr_feedback_stage_a: {
		description:
			'execute and persist mandatory PR-feedback Stage A checks on a content-bound revision',
		agents: ['architect'],
	},
	submit_council_verdicts: {
		description:
			'submit pre-collected council member verdicts for synthesis (architect MUST dispatch critic/reviewer/sme/test_engineer/explorer as Agent tasks first; this tool synthesizes only, it does not contact members)',
		agents: [],
	},
	submit_phase_council_verdicts: {
		description:
			'submit pre-collected phase-level council member verdicts for holistic phase synthesis (architect MUST dispatch all 5 council members with phase-scoped context first; this tool synthesizes only, it does not contact members)',
		agents: [],
	},
	declare_council_criteria: {
		description:
			'pre-declare acceptance criteria for a task before the coder starts work; criteria are read back during council evaluation',
		agents: [],
	},
	sbom_generate: {
		description: 'SBOM generation for dependency inventory',
		agents: ['architect'],
	},
	checkpoint: {
		description:
			'create named git checkpoints for save, restore, and delete — use before risky operations to enable rollback; a destructive restore previews first and requires the confirm_token issued in the preview (#2946)',
		agents: ['architect'],
	},
	pkg_audit: {
		description: 'dependency vulnerability scan — npm/pip/cargo',
		agents: [
			'architect',
			'critic_hallucination_verifier',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
			'test_engineer',
		],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	parse_lane_candidates: {
		description:
			'Parse [CANDIDATE] rows from a dispatch_lanes or collect_lane_results artifact (by output_ref), produce structured records with provenance, optionally persist to a per-batch sidecar JSONL. Pure-parser variant exists as internal module.',
		agents: ['architect'],
	},
	plan_conflict_check: {
		description:
			'read-only advisory check (#1656): compute a pairwise file-conflict matrix for N proposed parallel task groups using declared scopes and optional git co-change; returns a verdict (all_disjoint / conflicts_present / unknown_scopes), per-pair evidence, and a suggested serialization order. Writes nothing — the execution gate independently recomputes the verdict inline at dispatch time via the same helper. Call BEFORE attempting parallel dispatch to confirm disjointness.',
		agents: ['architect'],
	},
	write_pr_review_trigger_eval: {
		description:
			'persist the complete PR-review trigger evaluation with exact-set validation, dispatch provenance, and live merge-base verification',
		agents: ['architect'],
	},
	write_pr_review_artifact: {
		description:
			'persist schema-validated PR-review findings checkpoints and exact actionable feedback handoffs under the active run; reviewer verdicts marked `UNVERIFIED` persist to the findings ledger as `PENDING` records routed back to the reviewer — do not resubmit a row whose verdict is already recorded',
		agents: ['architect'],
	},
	pr_review_submission: {
		description:
			'submit a settled, head-bound PR review to GitHub through the gh PR Review API after the PR_REVIEW gate clears; architect-only, refuses while a gate is active or the run was aborted after settlement',
		agents: ['architect'],
	},
	export_pr_review_partial_results: {
		description:
			'export the validated partial results of an ABORTED PR_REVIEW run as a partial, non-authoritative artifact bound per-item to receipt-authenticated findings; architect-only, requires the gate cleared and an abort event binding session and head, never implies completion or feedback consent',
		agents: ['architect'],
	},
	prepare_pr_feedback_scope: {
		description:
			'prepare an exact file scope for one PR-feedback coder Task after immutable feedback verification settles',
		agents: ['architect'],
	},
	prepare_pr_feedback_commit_message: {
		description:
			'author a PR_FEEDBACK commit message that cannot go inline (e.g. a Co-Authored-By trailer) into a file OUTSIDE the repository; returns the path for git commit -F',
		agents: ['architect'],
	},
	test_runner: {
		description: 'auto-detect and run tests',
		agents: [
			'architect',
			'reviewer',
			'critic_finding_validator',
			'test_engineer',
		],
		// No prWorkflow capability (issue #3315 E1): test_runner executes test
		// suites in the working directory, so in a bound PR_REVIEW checkout its
		// outputs (snapshot files, fixtures) dirty the exact-PR-head tree the
		// workflow requires clean. The gate refuses it at admission with a
		// targeted message; validation runs through dispatch_lanes_async lanes
		// or PR_FEEDBACK Stage A.
	},
	test_impact: {
		description:
			'identify test files impacted by changed source files via import analysis',
		agents: [
			'architect',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
			'test_engineer',
		],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	mutation_test: {
		description:
			'executes pre-generated mutation patches against tests, evaluates kill rate against quality gate thresholds; test selection comes from explicit files (override) or source_files derived via the impact analyzer with a typed bounded fallback',
		agents: ['architect', 'test_engineer'],
	},
	generate_mutants: {
		description:
			'generate LLM-based mutation testing patches for source files; returns MutationPatch[] for direct consumption by the mutation_test tool',
		agents: ['architect'],
	},
	detect_domains: {
		description: 'detect which SME domains are relevant for a given text',
		agents: [
			'architect',
			'sme',
			'docs',
			'docs_design',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'critic',
			'critic_oversight',
			'explorer',
		],
	},
	git_blame: {
		description:
			'per-line git blame metadata: sha, author, date, summary for each line in a file',
		agents: ['reviewer', 'critic_finding_validator', 'explorer', 'architect'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	gitingest: {
		description: 'fetch a GitHub repository full content via gitingest.com',
		agents: ['architect', 'docs', 'explorer'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	retrieve_summary: {
		description: 'retrieve the full content of a stored tool output summary',
		agents: [
			'architect',
			'sme',
			'docs',
			'docs_design',
			'designer',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'critic_architecture_supervisor',
			'spec_writer',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'coder',
			'test_engineer',
		],
		// Safe to gate-allow: read-only retrieval of a stored summary artifact.
		// Necessary: the summarizer advertises this tool as the recovery path for
		// truncated outputs, so it must remain reachable during PR workflows.
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	retrieve_lane_output: {
		description:
			'retrieve paged full dispatch lane output by output_ref; use before consuming truncated lane previews or routing candidates from lane results',
		agents: ['architect'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	extract_code_blocks: {
		description: 'extract code blocks from text content and save them to files',
		// Write-capable NON-orchestrator roles only (issue #1778 C1). Read-only
		// lane roles (explorer, sme, reviewer) must not hold a file-writing tool;
		// architect is a delegating orchestrator that writes nothing directly, so
		// it must not hold a WRITE_TOOL_NAMES member either (capability-drift-guard
		// invariant: no write tool in AGENT_TOOL_MAP.architect).
		agents: [
			'docs',
			'docs_design',
			'designer',
			'spec_writer',
			'coder',
			'test_engineer',
		],
	},
	phase_complete: {
		description:
			'preflight every applicable phase gate, report all blockers, and atomically commit a current passing snapshot',
		agents: ['architect'],
	},
	run_phase_review: {
		description:
			'run the bounded phase-final review engine and persist complete content-addressed review evidence',
		agents: ['architect'],
	},
	repair_gate_evidence: {
		description:
			'quarantine recoverable exact-task gate evidence, rebuild from durable requirements, recover receipt-backed legacy marker wedges or the exact sentinel-only historical reset, and refuse every other receipt-less reconstruction',
		agents: ['architect'],
	},
	repair_knowledge_receipt_ledger: {
		description:
			'validate or repair authoritative knowledge receipts, preserve corrupt authority in bounded quarantine, require scoped re-evaluation, and backfill stable phase ids across the whole ledger (operation backfill_phase_id; phase/session_id do not scope the backfill)',
		agents: ['architect'],
	},
	record_directive_override: {
		description:
			'record an audited architect override for identified critical-directive violations without bypassing unreadable authority',
		agents: ['architect'],
	},
	save_plan: {
		description: 'save a structured implementation plan',
		agents: ['architect'],
	},
	update_task_status: {
		description: 'mark tasks complete, track phase progress',
		agents: ['architect'],
	},
	lint_spec: {
		description: 'validate .swarm/spec.md format and required fields',
		agents: ['architect', 'spec_writer'],
	},
	write_retro: {
		description:
			'document phase retrospectives via phase_complete workflow, capture lessons learned',
		agents: ['architect'],
	},
	write_drift_evidence: {
		description: 'write drift verification evidence for a completed phase',
		agents: ['architect'],
	},
	write_hallucination_evidence: {
		description:
			'write hallucination verification evidence for a completed phase',
		agents: ['architect'],
	},
	write_mutation_evidence: {
		description:
			'write mutation gate evidence for a completed phase; normalizes PASS/WARN/FAIL/SKIP verdicts and writes .swarm/evidence/{phase}/mutation-gate.json',
		agents: ['architect'],
	},
	declare_scope: {
		description: 'declare file scope for next coder delegation',
		agents: ['architect'],
	},
	scope_validate: {
		description: 'validate shell writes against an inline file scope',
		agents: ['architect'],
	},
	knowledge_query: {
		description: 'query swarm or hive knowledge with optional filters',
		agents: ['architect', 'skill_improver', 'spec_writer'],
	},
	doc_scan: {
		description: 'scan project documentation files and build an index manifest',
		agents: [
			'architect',
			'docs_design',
			'skill_improver',
			'spec_writer',
			'explorer',
		],
	},
	doc_extract: {
		description: 'extract actionable constraints from project documentation',
		agents: ['architect', 'docs_design', 'skill_improver', 'spec_writer'],
	},
	curator_analyze: {
		description:
			'run curator phase analysis and optionally apply knowledge recommendations',
		agents: ['architect'],
	},
	consensus_mine: {
		// Rendered into the architect system prompt, so it must not imply a single
		// artifact. Naming only the report was false: the run also prunes its own
		// older reports and appends to the shared recommendation dedup ledger,
		// whose root is `resolveKnowledgeStoreDir` — under a knowledge-link pointer
		// that ledger write lands in the shared cohort root, outside this project.
		description:
			'mine cross-run consensus from existing .swarm evidence into an immutable proposals-only report; also deletes its own reports past consensus.report_retention, appends to the shared recommendation dedup ledger (in the shared cohort root, outside this project, when a knowledge link is active), and mirrors proposals into pending swarm-memory proposals when memory is enabled',
		// The curator phase/postmortem roles are the consumers of cross-run
		// evidence; `curator` itself is NOT an AgentName (see
		// src/config/agent-names.ts) and using it here would be a compile error.
		agents: ['architect', 'curator_phase', 'curator_postmortem'],
		// `prWorkflow` is deliberately omitted: omitted tools are fail-closed in
		// PR_REVIEW / PR_FEEDBACK, which is the correct posture for a tool that
		// writes .swarm state during a review-only workflow.
	},
	knowledge_add: {
		description: 'store a new lesson in the knowledge base',
		agents: ['architect', 'coder'],
	},
	knowledge_recall: {
		description: 'search the knowledge base for relevant past decisions',
		agents: [
			'architect',
			'sme',
			'docs',
			'docs_design',
			'designer',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'critic_architecture_supervisor',
			'curator_init',
			'curator_phase',
			'skill_improver',
			'spec_writer',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'critic_oversight',
			'explorer',
			'coder',
			'test_engineer',
		],
	},
	knowledge_remove: {
		description:
			'delete an outdated swarm knowledge entry by ID (swarm tier only)',
		agents: ['architect'],
	},
	co_change_analyzer: {
		description: 'detect hidden couplings by analyzing git history',
		agents: ['architect'],
	},
	context_status: {
		description:
			'report current context-window headroom for the active session — returns tokens-used, usageSource (provider|estimated), model-limit with provenance (modelLimitSource: host|override|provider_cap|native|fallback; modelLimitResolution: user_provider_model|user_model|user_default|live_model_limit|static_provider_cap|static_native|static_default; fallbackActive: true when the denominator came from a static table or the flat 128k default — treat headroom as uncertain), usage-percent, threshold-state (none/warn/critical), model name, and provider. Pure read-only: no state mutation, no warning injection. Works whether context_budget.enabled is true or false.',
		agents: ['architect'],
	},
	search: {
		description:
			'Workspace-scoped ripgrep-style text search with structured JSON output. Supports literal and regex modes, glob filtering, and result limits. NOTE: This is text search, not structural AST search — use symbols and imports tools for structural queries.',
		agents: [
			'architect',
			'sme',
			'docs',
			'docs_design',
			'designer',
			'critic_hallucination_verifier',
			'skill_improver',
			'spec_writer',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
			'explorer',
			'coder',
			'test_engineer',
			'researcher',
		],
	},
	ast_grep: {
		description:
			'Read-only structural AST search using ast-grep patterns with optional language and glob filters. Use for syntax-aware code pattern searches; does not rewrite files.',
		agents: [
			'architect',
			'sme',
			'docs',
			'docs_design',
			'critic_hallucination_verifier',
			'spec_writer',
			'explorer',
			'coder',
			'test_engineer',
			'researcher',
		],
	},
	actionlint_scan: {
		description:
			'Run actionlint against GitHub Actions workflow YAML files with structured findings. Resolves actionlint lazily and does not modify files.',
		agents: ['architect', 'test_engineer'],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	osv_scan: {
		description:
			'Run OSV-Scanner against a workspace path and return structured dependency vulnerability findings. Resolves osv-scanner lazily and does not modify files.',
		agents: ['architect', 'test_engineer'],
		prWorkflow: {
			modes: ['PR_REVIEW'],
			capability: 'validate',
		},
	},
	gh_evidence: {
		description:
			'Fetch bounded GitHub pull request or issue metadata through gh for review and CI evidence. Resolves gh lazily and is read-only.',
		agents: ['architect', 'researcher'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	pr_workflow_status: {
		description:
			'Read-only architect observation of local git state (HEAD, branch, clean/dirty with a bounded changed-file list, remotes) plus a session-pinned PR workflow gate summary and the PR_FEEDBACK publication-generation section (state, attempts, invalidation reason, recovery guidance). For an active PR_REVIEW gate it also projects that derived state read-only: per-boundary settlement (post_explorer / post_reviewer / post_critic), per-lane coverage (accepted, rejected, one-line latest finding), and the bounded candidate inventory, each degrading to a typed unavailable state rather than an absence claim. Use to observe state under the fail-closed PR_REVIEW/PR_FEEDBACK gate. Never executes PR-controlled scripts and never reads another session gate.',
		agents: ['architect'],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	batch_symbols: {
		description:
			'Batched symbol extraction across multiple files. Returns per-file symbol summaries with isolated error handling.',
		agents: [
			'architect',
			'critic_hallucination_verifier',
			'reviewer',
			'critic_finding_validator',
			'critic_oversight',
			'explorer',
		],
	},
	suggest_patch: {
		description:
			'Reviewer-safe structured patch suggestion tool. Produces context-anchored patch artifacts without file modification. Returns structured diagnostics on context mismatch.',
		agents: ['architect', 'reviewer', 'critic_finding_validator'],
	},
	req_coverage: {
		description:
			'query requirement coverage status for tracked functional requirements',
		agents: [
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'spec_writer',
			'critic',
			'critic_oversight',
		],
	},
	get_approved_plan: {
		description:
			'retrieve the last critic-approved immutable plan snapshot for baseline drift comparison',
		agents: ['critic_drift_verifier', 'critic', 'critic_oversight'],
	},
	repo_map: {
		description:
			'query the repo code graph: importers, dependencies, blast radius, localization, ontology facts, package boundaries, and heuristic preflight packets before refactoring; ontology findings are advisory, not formal proofs',
		agents: [
			'architect',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'critic_architecture_supervisor',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'critic_oversight',
			'explorer',
			'coder',
			'test_engineer',
		],
		prWorkflow: {
			modes: ['PR_REVIEW', 'PR_FEEDBACK'],
			capability: 'observe',
		},
	},
	get_qa_gate_profile: {
		description:
			'retrieve the QA gate profile for the current or exact future plan identity: gates (reviewer, test_engineer, sme_enabled, critic_pre_plan, sast_enabled, council_mode, hallucination_guard, mutation_test, phase_council, drift_check, final_council), lock state, profile hash, the calling session\u2019s ratchet-tighter overrides, and the EFFECTIVE gates (profile merged with those overrides; durable across restart). Read-only and never creates state.',
		agents: ['architect'],
	},
	set_qa_gates: {
		description:
			'configure the QA gate profile for the current plan or bootstrap an exact future plan with swarm_id and plan_title. Architect-only. The initial selection may set explicit true/false values over defaults; later changes are ratchet-tighter and rejected once locked after critic approval. Supports: reviewer, test_engineer, sme_enabled, critic_pre_plan, sast_enabled, council_mode, hallucination_guard, mutation_test, phase_council, drift_check, final_council, plus adopt_legacy_binding_only for exact-binding recovery without mutating gates.',
		agents: ['architect'],
	},
	web_search: {
		description:
			'External web search (Tavily, Brave, SpecStream, or keyless Keenable) for architect-driven council research, SME domain research, researcher auto-research, and skill-improver research. Returns titled results with snippets, URLs, normalized query metadata, temporal intent, freshness, and removed stale years. Config-gated on council.general.enabled in the resolved config: global ~/.config/opencode/opencode-swarm.json, then project .opencode/opencode-swarm.json overrides. Requires a search API key for Tavily, Brave or SpecStream (SpecStream reads SPECSTREAM_API_KEY; searchProvider "keenable" needs none; KEENABLE_API_KEY optional). Used by the architect in MODE: COUNCIL to gather a RESEARCH CONTEXT before dispatching council agents, by SME for opt-in external skill/source evaluation, and by the researcher agent for multi-source auto-research.',
		agents: ['sme', 'researcher', 'skill_improver'],
	},
	web_fetch: {
		description:
			'Fetch the readable text of a single http(s) URL (architect-only). Returns decoded page text, document title, final URL after redirects, and an evidence reference. Reads primary sources that web_search only surfaces as snippets. Config-gated on council.general.enabled. Blocks private/loopback/link-local/metadata addresses (re-validated and re-pinned across redirects); enforces timeout and body size cap.',
		agents: [],
	},
	convene_general_council: {
		description:
			'Synthesize responses from a multi-model General Council. Accepts parallel member responses (Round 1, optionally Round 2), detects disagreements, and returns consensus points, persisting disagreements, and a structured synthesis. Architect-only. Config-gated on council.general.enabled in the resolved config: global ~/.config/opencode/opencode-swarm.json, then project .opencode/opencode-swarm.json overrides.',
		agents: [],
	},
	write_final_council_evidence: {
		description:
			'Persist project-scoped final council evidence to .swarm/evidence/final-council.json. PREREQUISITE: dispatch critic, reviewer, sme, test_engineer, and explorer as project-scoped Agent tasks and collect their CouncilMemberVerdict JSON — this tool synthesizes only. Rejects on insufficient quorum or CONCERNS with unresolved requiredFixes; normalizes verdicts to approved/concerns/rejected. Architect-only.',
		agents: [],
	},
	skill_generate: {
		description: 'compile knowledge entries into a structured SKILL.md draft',
		// 'architect' is intentionally omitted here; added via SKILL_AGENT_TOOL_MAP when skills.enabled === true (FR-004).
		agents: ['skill_improver'],
	},
	skill_list: {
		description: 'list generated skill files and their status',
		// 'architect' is intentionally omitted here; added via SKILL_AGENT_TOOL_MAP when skills.enabled === true (FR-004).
		agents: ['skill_improver'],
	},
	skill_apply: {
		description: 'activate a draft skill proposal',
		// 'architect' is intentionally omitted here; added via SKILL_AGENT_TOOL_MAP when skills.enabled === true (FR-004).
		agents: [],
	},
	skill_inspect: {
		description: 'inspect the content and source entries of a skill file',
		// 'architect' is intentionally omitted here; added via SKILL_AGENT_TOOL_MAP when skills.enabled === true (FR-004).
		agents: ['skill_improver'],
	},
	run_stale_reconciliation: {
		description:
			'reconcile skills against the knowledge store: mark skills stale when source knowledge is archived or deleted, or clear stale markers',
		agents: ['architect'],
	},
	skill_regenerate: {
		description:
			'regenerate an active skill by re-clustering its source knowledge entries and updating the SKILL.md in place',
		// 'architect' is intentionally omitted here; added via SKILL_AGENT_TOOL_MAP when skills.enabled === true (FR-004).
		agents: [],
	},
	skill_retire: {
		description:
			'retire a generated skill by adding a retired.marker file; retired skills are excluded from scoring and injection',
		// 'architect' is intentionally omitted here; added via SKILL_AGENT_TOOL_MAP when skills.enabled === true (FR-004).
		agents: [],
	},
	skill_improve: {
		description: 'run the skill_improver agent to review and refine skills',
		// 'architect' is intentionally omitted here; added via SKILL_AGENT_TOOL_MAP when skills.enabled === true (FR-004).
		agents: ['skill_improver'],
	},
	spec_write: {
		description: 'author or update .swarm/spec.md for the current project',
		agents: ['spec_writer'],
	},
	knowledge_receipt: {
		description:
			'file a receipt for retrieved knowledge (applied/ignored/contradicted + new lessons), recorded as immutable knowledge events',
		agents: [
			'architect',
			'sme',
			'docs',
			'docs_design',
			'designer',
			'critic_sounding_board',
			'critic_drift_verifier',
			'critic_hallucination_verifier',
			'critic_architecture_supervisor',
			'curator_init',
			'curator_phase',
			'skill_improver',
			'spec_writer',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'coder',
			'test_engineer',
		],
	},
	knowledge_receipt_status: {
		description: 'receipt status',
		agents: ['architect'],
	},
	knowledge_archive: {
		description:
			'archive (default), quarantine, or purge a swarm or hive knowledge entry by ID with an immutable audit tombstone; purge requires an admin flag',
		agents: ['architect'],
	},
	swarm_memory_recall: {
		description:
			'recall scoped Swarm memory for the current repository as untrusted background',
		agents: [],
	},
	swarm_memory_propose: {
		description:
			'create a pending Swarm memory proposal; does not write durable memory directly',
		agents: [],
	},
	swarm_memory_outcome: {
		description:
			'record useful, dead-end, or corrected outcomes and, when enabled, synchronously refresh deterministic memory lessons',
		agents: [],
	},
	swarm_command: {
		description:
			'run supported /swarm commands through the canonical command registry',
		agents: [
			'architect',
			'sme',
			'researcher',
			'docs',
			'docs_design',
			'designer',
			'reviewer',
			'critic_finding_validator',
			'critic',
			'explorer',
			'coder',
			'test_engineer',
		],
	},
	dispatch_lanes: {
		description:
			'dispatch read-only exploration/review lanes concurrently and BLOCK until all finish; prefer dispatch_lanes_async for non-blocking dispatch, use this only when promptAsync is unavailable',
		agents: ['architect'],
	},
	dispatch_lanes_async: {
		description:
			'launch read-only advisory lanes non-blockingly and return a batch id plus lane session handles immediately; each lane agent must be a registered generated agent name (unregistered bare roles are refused on multi-swarm hosts); launch_timeout_ms is only a promptAsync acceptance budget, not a lane runtime timeout; failure_class async_unsupported means the connected host lacks promptAsync, so fall back to blocking dispatch_lanes; poll incrementally with collect_lane_results (wait omitted), or join with wait: true for all results',
		agents: ['architect'],
	},
	collect_lane_results: {
		description:
			'collect/poll a dispatch_lanes_async batch — OBSERVATION ONLY; it can never cancel or abort a lane. A presumed-stale sweep runs on every call, settling lanes past the horizon: idle host to stale, unobservable host to a typed liveness error. The wait budget (timeout_ms) bounds this observer call only — its expiry, a missing messages client, or a degraded liveness probe never kills a lane, never proves it died, and never settles anything. If a collection returns pending lanes, poll again first; busy/retry host status is live evidence, not failure. Cancellation is a distinct, explicit, authorized, potentially destructive action: use cancel_lane_batch (confirm: true + reason), never this tool. An explicit operator cancellation settles as the distinct operator_cancelled class — not liveness. Unsettled lanes are reported in pending_lanes (batch_id, lane_id, status, output_ref) regardless of include_pending. Does not advance workflow gates. Settled-lane inline output is delivered once: later polls set output_omitted_repeat: true and omit output but keep output_ref for retrieval via retrieve_lane_output.',
		agents: ['architect'],
	},
	cancel_lane_batch: {
		description:
			'cancel ACTIVE lanes of a dispatch_lanes_async batch — the only cancellation surface (collect_lane_results cannot cancel). Destructive and authorization-gated: requires confirm: true + a bounded reason, recorded on cancelled terminals as the distinct operator_cancelled class (never liveness; not auto-retryable, never consumes retry budget — re-dispatch explicitly). Race-safe per lane: busy/retry refused (live work is never destroyed — human force path: /swarm abort-pr-workflow); degraded/absent status probe refuses the whole batch fail-closed; idle or host-unknown sessions may be cancelled; a child completing in the race window is preserved; an abort timeout never claims cancellation.',
		agents: ['architect'],
	},
	summarize_work: {
		description:
			'emit a short structured summary of completed work (key decisions, assumptions, risks, constraints) at task completion; rolls up per phase for architecture-supervisor review. Advisory, never blocks.',
		agents: [
			'architect',
			'sme',
			'researcher',
			'docs',
			'docs_design',
			'designer',
			'explorer',
			'coder',
			'test_engineer',
		],
	},
	write_architecture_supervisor_evidence: {
		description:
			'persist the architecture supervisor verdict for a phase (architect MUST dispatch critic_architecture_supervisor first and collect its JSON verdict; this tool persists only, it does not contact the supervisor)',
		agents: ['architect'],
	},
	lean_turbo_plan_lanes: {
		description:
			'partition phase tasks into parallel lanes based on file-scope conflicts for Lean Turbo execution',
		agents: [],
	},
	lean_turbo_acquire_locks: {
		description:
			'acquire file locks for all files in a lane (all-or-nothing) before lane execution',
		agents: [],
	},
	lean_turbo_runner_status: {
		description: 'read Lean Turbo run state from .swarm/turbo-state.json',
		agents: [],
	},
	lean_turbo_critic: {
		description:
			'dispatch a read-only critic agent to evaluate boundary conditions for a completed Lean Turbo phase (satisfies the turbo.lean.phase_critic gate)',
		agents: [],
	},
	lean_turbo_review: {
		description:
			'dispatch a read-only reviewer agent to evaluate a completed Lean Turbo phase',
		agents: [],
	},
	lean_turbo_run_phase: {
		description:
			'Execute a phase using Lean Turbo parallel lane execution. Plans lanes, acquires file locks, and dispatches coder agents concurrently. Use when Lean Turbo is active and you want to execute all tasks in a phase in parallel lanes.',
		agents: [],
	},
	lean_turbo_status: {
		description:
			'returns Lean Turbo configuration and active status for the current session',
		agents: [],
	},
	swarm_apply_patch: {
		description:
			'Apply a unified diff patch to workspace files with exact context matching, atomic writes, and path validation. Use standard unified diff format only — does NOT support *** Begin Patch / *** Update File payloads (use native apply_patch for those).',
		agents: ['coder', 'test_engineer'],
	},
	external_skill_discover: {
		description:
			'Discover external skill candidates from configured sources. Returns a disabled message when external_skills.curation_enabled is false.',
		agents: [],
	},
	external_skill_list: {
		description:
			'List external skill candidates in the quarantine store. Returns a disabled message when external_skills.curation_enabled is false.',
		agents: [],
	},
	external_skill_inspect: {
		description:
			'Inspect a specific external skill candidate by ID. Returns a disabled message when external_skills.curation_enabled is false.',
		agents: [],
	},
	external_skill_promote: {
		description:
			'Promote a validated external skill candidate to an active generated skill. Returns a disabled message when external_skills.curation_enabled is false.',
		agents: [],
	},
	external_skill_reject: {
		description:
			'Reject an external skill candidate after evaluation. Promoted and revoked candidates are refused; revoke a promoted candidate instead. Returns a disabled message when external_skills.curation_enabled is false.',
		agents: [],
	},
	external_skill_delete: {
		description:
			'Delete an external skill candidate from the quarantine store. Records with unrevoked promotion history, malformed history, or unparseable JSON are kept and refused; revoke first or inspect them by hand. Returns a disabled message when external_skills.curation_enabled is false.',
		agents: [],
	},
	external_skill_revoke: {
		description:
			'Revoke a previously promoted external skill, including a rejected candidate that still has promotion history. Removes only files whose recorded hash or legacy owner matches and refuses malformed or unverifiable promotion identities, leaving the record unchanged. Returns a disabled message when external_skills.curation_enabled is false.',
		agents: [],
	},
	epic_next_wave: {
		description:
			'Epic Mode: the single, idempotent way forward while an epic is open. Closes the active wave once every task is resolved (recording per-task outcomes and declared-vs-actual divergence, which Epic learning uses to plan later waves), keeps phases in order, and issues the next wave of disjoint tasks with dispatch instructions. Returns a status: dispatch | declare-scopes | in-progress | blocked | phase-ready-for-review | epic-complete | refused. Requires `epic.mode.enabled: true` and an epic opened by `/swarm epic start`.',
		agents: [],
	},
	epic_phase_review: {
		description:
			'Epic Mode phase readiness: dispatch a read-only phase reviewer, then (only if it APPROVES) a read-only phase critic over the completed phase; parse both verdicts from the agents and record them to .swarm/evidence/{phase}/epic-phase-review.json. Required by phase_complete while an epic is open for the current plan; re-run after any fix (evidence is bound to the plan and phase task evidence).',
		agents: [],
	},
} satisfies Record<string, ToolMeta>;

/** Union type of all valid tool names (the metadata keys). */
export type ToolName = keyof typeof TOOL_METADATA;

// Compile-time guard: every tool name must be snake_case (no camelCase).
type AssertSnakeCase<T extends string> =
	T extends `${string}${Uppercase<string>}${string}` ? never : T;
type _ToolNamesSnakeCaseCheck = AssertSnakeCase<ToolName>;

/** Readonly array of all tool names, in metadata declaration order. */
export const TOOL_NAMES: readonly ToolName[] = Object.keys(
	TOOL_METADATA,
) as ToolName[];

/** Set for O(1) tool name validation. */
export const TOOL_NAME_SET: ReadonlySet<ToolName> = new Set(TOOL_NAMES);

export function getPrWorkflowToolCapability(
	toolName: string,
	mode: 'PR_REVIEW' | 'PR_FEEDBACK',
): 'observe' | 'validate' | null {
	const metadata = (TOOL_METADATA as Record<string, ToolMeta>)[toolName];
	if (!metadata?.prWorkflow?.modes.includes(mode)) return null;
	return metadata.prWorkflow.capability;
}

/** Human-readable descriptions, keyed by tool name. */
export const TOOL_DESCRIPTIONS: Partial<Record<ToolName, string>> =
	Object.fromEntries(
		Object.entries(TOOL_METADATA).map(([name, meta]) => [
			name,
			meta.description,
		]),
	) as Record<ToolName, string>;

/**
 * Default tool permissions per agent, inverted from each tool's `agents` list.
 * All agent names are initialized (agents with no tools keep an empty array, e.g.
 * the council members). Tools with `agents: []` stay OUT of this default map
 * and are applied only via opt-in maps such as MEMORY_AGENT_TOOL_MAP or
 * GENERAL_COUNCIL_AGENT_TOOL_MAP.
 */
export const AGENT_TOOL_MAP: Record<AgentName, ToolName[]> = (() => {
	const map = Object.fromEntries(
		ALL_AGENT_NAMES.map((agent) => [agent, [] as ToolName[]]),
	) as Record<AgentName, ToolName[]>;
	for (const [name, meta] of Object.entries(TOOL_METADATA)) {
		for (const agent of meta.agents) {
			map[agent].push(name as ToolName);
		}
	}
	return map;
})();
