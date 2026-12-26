# Acceptance Checks and the Red Checkpoint

Use this reference for Phase 2.5 (freezing the checks) and Phase 4 (proving they flip). The loop replaces ritual TDD with acceptance-test-driven development: every acceptance criterion becomes an executable check, proven to fail on the pre-fix tree for the right reason, frozen before any fix code exists, and independently replayed by the plan critic and the implementation reviewer. Method grounding is cited by title/URL in `references/method-provenance.md`; treat reported figures as reported, not re-derived.

## The loop

1. For every numbered acceptance criterion (`ACn`) in `01-issue-summary.md`, write exactly one row in the `## Acceptance checks` table appended to `02-reproduction.md` (see `references/evidence-artifacts.md` for the exact header and column set). The `argv` cell must never contain a literal `|` - `trace-check.sh` splits each row on `|`, so a pipeline in `argv` corrupts the row; write the pipeline as a small script under `repro/` and put the script's invocation in `argv` instead.
2. Run the executable classes against the pre-fix tree with `repro-check.sh run`. A DISCRIMINATING check that also passes on the buggy tree is vacuous and rejected - it carries no information about whether the bug is fixed (the bug-contrast replay rule below).
3. Freeze the check set with `repro-check.sh checkpoint` before any production fix code exists. The checkpoint tree-id must differ from the Phase 0 tree-id only by paths listed in `repro/checkpoint.manifest` - this is validated mechanically at `trace-check.sh phase 2.5`.
4. Phase 4 re-runs every check against the fixed tree; results are appended to the same table's `post-fix` column and echoed in `08-test-results.md`.

The acceptance-table parser accepts either LF or CRLF line endings by removing
only each record's terminal CR before matching the header and rows. Embedded
C0/DEL control bytes (including controls in `AC`, `class`, `check`, `argv`,
`expect`, or `notes`) and rows without exactly ten pipe-separated fields are
rejected before any cell is used in a diagnostic. This keeps table validation
and the semantic digest deterministic across Windows and POSIX checkouts.

## The three executable classes, plus NON-EXECUTABLE

- **DISCRIMINATING** - behavior the bug breaks. Must be RED on the pre-fix tree for the expected reason (base exit nonzero and output matching `--expect`), GREEN after the fix. This is the class the bug-contrast replay rule applies to hardest.
- **PRESERVING** - behavior that must not change: compatibility, safety negatives, existing callers named by the impact analysis. Must be GREEN before and stay GREEN after.
- **NEW-SURFACE** - the check exercises a symbol, file, or script that does not exist at base, so a RED result is impossible by construction; the base run is an expected ERROR instead. Evidence is GREEN on the fixed tree plus a mandatory Phase 4.5 revert/mutation probe on the new code. A NEW-SURFACE row can never be satisfied by a rule-out - it always needs the probe.
- **NON-EXECUTABLE** - closed reason enum only: `DOCS_ONLY`, `HOST_ONLY`, `PRODUCT_DECISION`, `EXTERNAL_SERVICE_UNAVAILABLE`. Each requires named substitute evidence (a captured manual procedure, a doc diff, or a dry-run transcript) in the `notes` column, and is forbidden whenever an isolated fixture or synthetic instance could make the criterion executable instead. Nondeterministic behavior (flaky timing, races) gets a synthetic-instance DISCRIMINATING check - never a NON-EXECUTABLE row. The plan critic approves every NON-EXECUTABLE row individually before APPROVE.

## Bug-contrast replay

A DISCRIMINATING check only counts once `repro-check.sh run` has shown it failing on the pre-fix tree for the expected reason (`--expect` regex match on the base log). A check that passes on both the buggy and the fixed tree proves nothing about the bug and is rejected - this is the load-bearing finding behind this whole loop: a meaningful share of "test passed" validation events in agentic repair carry no information because the check also passes on unfixed code, and replaying checks against the pre-fix state is what catches it (see `references/method-provenance.md`). A PRESERVING check counts only after it is shown GREEN on the pre-fix tree - a PRESERVING row that is RED at base is not proving preservation, it is a mislabeled DISCRIMINATING row.

## Test-author context (roles only)

Research measured that an agent's own generated tests overfit toward validating that same agent's own patches. Where subagent dispatch is available, use a fresh, independent context to author the checks: it receives the issue summary and the root cause, never a candidate fix, and hands back checks the implementer later receives as a frozen spec it cannot edit. Select an independent check author whose model is not the implementer's model (a different model family where routing allows, because a same-family fresh context reduces but does not eliminate the overfitting risk the research measured) and whose tier is the strongest tier available to the session - a stated selection rule rather than a lowest-cost default, keeping this a role/tier description with no named vendor or model. Record the check author's agent type and model in the trace (in `02-reproduction.md`; `state.md` keeps its fixed key schema) so independence and tier selection are auditable. When dispatch is available but every routable author runs the implementer's model, use a fresh-context author on that model and disclose it, or report `BLOCKED`. Without dispatch, the orchestrator authors and freezes the checks itself, and the plan critic independently replays them before APPROVE; that limitation is disclosed in `06-critic-review.md` and the final response.

## Red checkpoint manifest and amendment procedure

`repro/checkpoint.manifest` lives in the git-excluded trace directory. Each successful `repro-check.sh checkpoint` publishes a `# issue-tracer checkpoint manifest v2 rows=<N>` or `v3 rows=<N>` header, followed by one tab-separated row per checkpoint event. Format 2 preserves the existing replay in checkouts with the canonical runner. Without that runner, format 3 records a portable replay template that looks for a vendored runner, then a user-installed runner, then the canonical repository runner. It stops after the first readable candidate and propagates a verification failure. `verify-generated` checks artifact bytes. Run the generated replay separately to verify that a runner is available and the checks execute. Once a checkpoint uses format 3, later entries keep it. Each row contains exactly ten fields in sequence: seq, kind (`CHECKPOINT` or `AMEND`), path, blob id, mode, check id, argv, expected regex, base SHA, and reason. The number of data rows must equal `<N>`. Existing v1 manifests retain the same row and count checks. Phase 4 requires generated replay verification for both v2 and v3 manifests, and the external checkpoint anchor covers the version header. The generated base replay copies a frozen path only if it is absent at that check's base or the exact `<check-id>\t<path>` pair is declared in `repro/checkpoint.copies`; an undeclared path present at base is left as base bytes, and `NEW-SURFACE` checks receive no copies. Add a declaration just before the checkpoint of its pair: a line for a pair that is not frozen yet stops every checkpoint, and a later line for a file at base makes the driver stale. Manifest identity is the `(path, check-id)` pair, so distinct checks may share a path when they capture the same current bytes. Files are formatted with the repo's own formatter before hashing, and new checks live in their own new files (never appended to an existing file already at the 500-line test-file cap) so a later formatter pass does not silently change a frozen blob.

Four properties are mechanically enforced, by both `checkpoint` and `verify-checkpoint`. First, **a frozen pair cannot be re-frozen**: once a `(path, check-id)` pair appears in the manifest, a plain `repro-check.sh checkpoint` on that pair exits 2, while a different check id may checkpoint the same path only after hashing the current bytes. `verify-checkpoint` independently rejects any later row for the same pair that is not an `AMEND`, so a forged duplicate `CHECKPOINT` row is refused too, and an `AMEND` must name an existing exact pair. Second, **the effective manifest has one blob per path**: multiple check ids sharing a path are deduplicable only when their latest blobs are identical; divergent effective blobs fail closed instead of becoming path-only last-writer-wins. Third, **the recorded row count is validated**: the header's `rows=<N>` must equal the number of data rows actually present. Fourth, **seq continuity is validated**: the seq column must run 1..N with no gaps and every row must carry exactly ten fields. The count and seq checks are complementary and neither is sufficient alone - seq continuity is only a *prefix* invariant, so truncating the tail (`head -3`, or dropping the last row) leaves the survivors perfectly contiguous; the count is what catches that, and seq is what catches a deletion in the middle. Together they make deleting, truncating, reordering, duplicating, or mangling a row exit 2 in both commands instead of silently dropping that check out of the replay set.

These row-shape properties do not by themselves inspect frozen content. The external checkpoint anchor below binds both content identity and the ordered acceptance-table semantics. Reviewers must retain the literal receipt emitted before implementation and verify it after the fix. The manifest and table remain agent-writable trace artifacts, so an in-place field edit, a semantic-table edit, a delete-and-refreeze, or a restamped state file is not independently authoritative; the old receipt is what makes those changes fail closed. A byte-identical refreeze is valid because it preserves the anchored digests and checkpoint tree id.

So be precise about what is bought. The manifest-only rules close the ACCIDENTAL routes - a partial write, a botched hand edit, a truncating rewrite - and they close the one route that previously needed no editing at all: re-running the sanctioned freeze command to re-baseline a weakened check to green. A deliberate manifest edit or delete-and-refreeze fails when a reviewer verifies the pre-implementation external receipt. The plan critic and implementation reviewer still assess the semantic adequacy of the originally frozen checks; receipt verification does not make a weak check meaningful. Treat the manifest as a record to verify, never as a guarantee that its checks are adequate. A `v1` header with no `rows=` count is rejected outright for the same reason - accepting it for compatibility would itself be a one-line way to switch the count check off.

Amending a frozen check (the check was wrong or the acceptance criterion changed) appends a new manifest entry rather than editing the old one, with a closed reason: `CHECK_WRONG` or `AC_CHANGED_BY_USER`. Both reasons require a fresh RED/GREEN replay before the amendment counts. Formatting changes to a frozen file are not a special exemption: use `CHECK_WRONG` or `AC_CHANGED_BY_USER` only when the check is genuinely being amended, then replay and review the result. The plan critic (before implementation) or the implementation reviewer (after) approves every amendment. Record each amendment as a section `## Amendment A<n>` in `07a-execution-log.md` (what, reason, new blob id, RED/GREEN replay paths, owning commit; see `references/evidence-artifacts.md`). Each ruling on it is one line in that section: `ruling: <APPROVE|NEEDS_REVISION> gate=<plan-critic|implementation-review> dispatch: subagent_type=<type> invocation=<id>`. A ruling is never a plan round. The three-cycle bound: after three `ruling:` lines without an APPROVE, the next line is `consult: <path>`, and after that consult the owner decides. Under protocol `3.2.0`, rule `amendment-cycles` checks ruling shape, distinct amendment headings, that the dispatch type is not general, general-purpose, explore or Explore, and that a `consult:` line follows the third ruling without an APPROVE before any fourth ruling; the owner decision after the consult, and that every amendment ends in an APPROVE, are human-enforced. The check-adequacy bar in `references/critic-gate.md` (**Check adequacy**) binds each ruling. Deleting or weakening a check to reach green, instead of amending it with a recorded reason, is a Full-Resolution Contract anti-tampering violation (clause 8).

## External checkpoint anchor

After the final Phase-2.5 checkpoint and before any production edit, run `repro-check.sh anchor --slug <slug>`. It first verifies the manifest and that every executable table row's `check`, `argv`, and `expect` matches the effective manifest, then emits exactly one line in this shape:

```text
issue-tracer-checkpoint-v1 slug=<slug> manifest=<40-hex manifest blob> semantics=<40-hex acceptance-table digest> tree=<40-hex checkpoint-tree-id> copies=<40-hex checkpoint.copies blob>
```

The implementation owner publishes that literal in the issue, PR, or other reviewer-visible external conversation and records the artifact location in the trace as a non-authoritative discovery copy. Publication and its before/after timing are human-enforced: `trace-check.sh` cannot observe that external conversation. The owner must not regenerate it after implementation begins. An independent reviewer copies the published literal into `repro-check.sh verify-anchor --slug <slug> --receipt '<literal>'`; verification compares the current manifest digest, the current ordered `AC/class/check/argv/expect` digest, `state.md`'s recorded `checkpoint-tree-id`, and the blob id of `repro/checkpoint.copies` (of empty input when there is no such file). It deliberately does not compare the live working-tree tree, which changes as the fix is implemented. Malformed, stale, tampered, semantic-table-edited, or delete-and-refreeze evidence fails closed; a byte-identical refreeze remains valid because it has the same content identity.

Before posting the anchor comment, re-fetch the target issue's comment thread and check for a rival: an `issue-tracer-checkpoint-v1` literal posted by an `OWNER`, `MEMBER`, or `COLLABORATOR` that is not your own (your OWN prior anchor is the comment whose URL your trace recorded as its discovery copy — identify it by that URL, never by digest equality, because two sessions on the same slug and base can share a tree digest; a literal from an untrusted author association is recorded and mentioned to the user, not an automatic halt), or an active claim comment that is not yours (newer or older; crossed claims halt both sessions and the earliest claim is only the suggested winner), means a parallel trace is live on the same work. Do not publish — halt and surface the collision to the user (Non-Negotiable Rules 13-14). Re-fetch again immediately after publishing: a rival literal that predates yours is surfaced the same way. In the recorded 2026-11-11 incident, two sessions published anchors to the same issue sixteen minutes apart and neither noticed; the fetch-before-post check would have exposed the collision hours before either PR was opened.

A receipt without `semantics=` is rejected as `malformed anchor receipt`: it
never bound the acceptance table, so there is no safe migration. Recheck and
re-anchor such a trace before implementation; once implementation has begun,
stop and obtain a new reviewed checkpoint rather than regenerating the receipt
silently.

A receipt without `copies=`, from a skill before 3.2.1, does not bind the
declarations. `verify-anchor` accepts it with a note only while the driver has no
`base bytes kept` note; that proves placement only when `verify-generated` also
passes. To finish such a trace, list every frozen file of a
`PRESERVING` or `DISCRIMINATING` check that exists at its base, also when the
bytes are equal, in `repro/checkpoint.copies`. The driver, manifest and published
receipt then stay valid. Exception: a driver with `--frozen-copy` for a
`NEW-SURFACE` check (some skills before 3.2.1) stays stale; it needs a new
reviewed checkpoint and anchor.

## Dependency strategy

`repro-check.sh run` defaults to `--deps link`: if the repo root has `node_modules` (or the equivalent) and the temporary worktree does not, it is linked in rather than reinstalled, so checks run fast and against the same dependency tree as the rest of the session. `--deps none` skips this for checks with no such dependency. Never use a live install inside the throwaway worktree for a check that is expected to run repeatedly during Phase 2.5/4/4.5 iteration - that reintroduces the cost the link mode avoids.

## Characterization tests

When the fix touches a code path with no existing test coverage and the change puts existing behavior at regression risk, pin the current behavior with a PRESERVING characterization test before writing the fix - this is a stronger commitment than the general "PRESERVING" class, because its whole purpose is guarding against your own change rather than a pre-existing caller.

## Ranking-after-critic-replay rule

Multi-candidate patch trials (Phase 3, "may" for close calls) rank candidates by which acceptance checks they green, then by minimality - but only after the plan critic has independently replayed the frozen checks. Ranking candidates by self-authored checks before that replay reintroduces exactly the same-agent overfitting risk the separate test-author context exists to avoid.

## Tautology and revert/mutation probe recipes

A tautology check is one that passes regardless of the underlying logic (e.g. asserting a call happened without asserting its result, or asserting a mocked stub's own return value). Scan for these during Phase 4.5: does the check fail if the fix line is reverted? Does it fail if a single boundary condition in the fix is mutated (flip a comparison operator, invert a boolean, off-by-one an index)? A check that survives its own revert/mutation probe unchanged is a tautology and must be rewritten before it can satisfy any class, DISCRIMINATING or NEW-SURFACE.

Minimal recipe: `git stash` the fix hunk (or apply the inverse patch) in the throwaway worktree, re-run the check with `repro-check.sh run` against that reverted tree, and confirm it goes RED; restore the fix and confirm GREEN again. For NEW-SURFACE rows this probe is mandatory, not optional, because the base run can never independently demonstrate discrimination. Save the revert run's output as `repro/<check>.revert.log` and record `revert-probe: RED repro/<check>.revert.log` in that check's `08-test-results.md` block; under protocol `3.2.0`, rule `new-surface-revert-probe` fails a NEW-SURFACE block that lacks the line or whose log file does not exist.

## Self-referential pin bypass classes

Issue #3956 is the source of these seven classes of self-referential test-pin bypasses.

| class | how it hides | test the author applies | example |
|---|---|---|---|
| Glob entry | A glob can include a pin that the author did not intend to be in scope. | Run the test configuration and list every file matched by the glob. | `include: ["tests/**/*.test.ts"]` |
| Array spread | A spread can supply a pin indirectly, outside the visibly pinned list. | Print the resolved array and verify each member and its origin. | `include: [...sharedTests]` |
| Second key of the same name | A duplicate key can override the pin or a prior exclusion silently. | Parse the config source or AST before evaluation (not the evaluated object) and assert the key occurs once in that object literal. | Two `include` keys in one object |
| Plugin `config()` hook | A plugin hook can rewrite test configuration after the initial pin. | Inspect the post-hook configuration and compare it with the intended pin. | `config()` changes `test.include` |
| `test.dir` | A directory setting can redirect test collection away from the pinned test. | Check the resolved `test.dir` and confirm collection includes the pin. | `test: { dir: "tests/smoke" }` |
| Narrowed `include` | A narrowed include pattern can exclude the pinned test while leaving selected tests. | Enumerate collected files and prove the pinned test remains in the set. | `include: ["tests/unit/a.test.ts"]` |
| Guard excluding only the pin | A guard may exclude only the pin while allowing other files to satisfy the check. | Examine the guard and demonstrate that it rejects only the pin path. | `if (file !== pinnedTest) run(file)` |

## Tier scaling

- **Tier S**: separate check-author context is optional; the revert/mutation probe is optional unless a NEW-SURFACE row or a risk trigger is present.
- **Tier M/L**: a separate check-author context is required when subagent dispatch is available, and the revert/mutation probe is required for every DISCRIMINATING check at tier L, and for any check touching a risk-trigger surface at tier M.

## When the path does not apply

Some issues (pure documentation fixes, non-executable product decisions already resolved by classification) have no meaningful acceptance check at all. Use NON-EXECUTABLE rows with named substitute evidence rather than forcing an artificial executable check, and let the plan critic confirm the justification is real rather than a shortcut around the loop.

## Contract addendum (2026-10-12)

- **Named-mutation discipline.** Every DISCRIMINATING check must name, in its
  08-test-results block, one concrete mutation that kills it and the test that
  fails under it — "the suite passes" is not evidence a check bites. A check
  whose named mutant survives the shipped suite is a coverage gap, not a pass.
  Probe hygiene is part of the contract: restore with `git checkout -- <file>`
  after every probe and verify `git status --porcelain` clean before any
  commit — a stray uncommitted mutant can ride explicit-path staging into the
  fix commit.
- **Probe entry-state precondition.** `git checkout -- <file>` restores from
  the INDEX, so a restoring probe run on a tree with UNCOMMITTED fix work
  silently reverts that work — and the post-run `git status --porcelain`
  check then reads clean, because the restore "cleaned" the tree while
  destroying the fix (recurred on the PR #3592 round despite stored lessons).
  Every probe script that restores via checkout must REFUSE TO START when
  `git status --porcelain --untracked-files=no` is non-empty — commit the fix
  first — and must leave the entry state exactly as found. When probing
  uncommitted work is unavoidable, snapshot each target file before mutating
  it and restore from the snapshot, never from the index.
- **Attributed kills, not marker kills.** A mutation counts as killed only
  when the probe records all four steps: (1) the target suite/check is GREEN
  at baseline, (2) the mutation actually landed (assert the mutated text is
  present before running), (3) the NAMED test or check goes RED under the
  mutation — matched by its name or failure text, not a generic `(fail)` or
  nonzero-exit anywhere in the output — and (4) restoration is verified. A
  probe that accepts any failure line as a kill can be satisfied by an
  unrelated failure and overstates the evidence.
- **Runtime oracles inside a check.** A check that runs the subject to learn
  its behaviour follows four rules: (1) source reading may select the subject
  to run, never prove its behaviour; (2) a boundary control passes at the
  limit, so the check is shown to accept the case just inside the bound as well
  as to reject the case outside it; (3) the failing run is matched by the
  subject's own failure text, not by a nonzero exit or a generic marker; (4)
  the check's plan text states its residual, meaning what the oracle does not
  exclude. A finding that an oracle misses a case it states as residual is not
  BLOCKING (`references/critic-gate.md`, **Check adequacy**).
- **One owning commit per fixture.** A committed check fixture has exactly one
  owning commit in a stack, and the plan names it. A fixture that two commits
  edit, or that a later commit rewrites, loses its frozen blob id and costs a
  checkpoint AMEND.
- **Frozen-docstring wording.** Check authors must phrase frozen-file
  docstrings to stay true at both ends: "RED at base, GREEN after the fix",
  never "must FAIL at the current tree" — the file ships and the claim becomes
  false, and correcting it costs a checkpoint AMEND plus a re-anchored receipt.
- **Replay script at freeze.** Write `repro/replay-all.sh` beside the manifest:
  one explicit `repro-check.sh run` per check with `--base --class --id
  --expect --copy --deps` spelled out (every file the base leg needs listed in
  `--copy`). Replays then run one command instead of re-assembling flags — an
  omitted `--copy` silently rewrites certified RED base logs as ERROR.

## Published acceptance commands

Use the published issue's `argv:` verbatim for each executable acceptance criterion and prove that command at both revisions. When a published command cannot witness the fix, record the AC, both commands, and the observed base and head outcomes. Correct the issue with the maintainer before claiming parity. For a GitHub-backed trace, record `published-issue: https://github.com/OWNER/REPO/issues/NUMBER` in `state.md` so Phase 4 fetches the live issue body and checks parity. The validator treats the published command as text.

**Several-issue binding (collated traces).** When a trace consolidates criteria published across several issues, `state.md` may additionally record `published-on:` — a comma-separated list of further issue URLs on the SAME repository (blank entries are ignored; anything that is not a valid same-repo issue URL fails the rule, as does a `published-on` value from which no valid URL parses). `published-issue:` stays FIRST in the binding order. Phase 4 fetches every bound body (each bounded) and joins them on stdin with the exact marker line `<<<published-issue-body-separator>>>`; the checker requires the number of joined bodies to equal the number of bound issues, so a body that itself contains that marker line fails closed instead of creating a phantom split. A duplicate criterion id appearing in several bodies is accepted only when its `class` and `argv` are identical, and differing duplicates fail closed. When a row of the trace is found in none of the bound bodies, the rule fails naming that row and the issues searched. The external checkpoint anchor binds the FIRST listed issue (the `published-issue:` value).

**Renumbered collated criteria.** When a collated trace renumbers source criteria (trace `AC5` carries what source issue published as `AC1`), record `published-ac-map:` — comma-separated pairs `AC<trace>=<issueNum>#<sourceAC>` (for example `AC5=4153#AC1`). A map is valid only with at least two bound issues; a single-bound trace carrying a map fails the rule closed (its criteria all resolve by literal id). Mapping applies per body BEFORE any cross-body literal merge: the mapped source is consumed inside its own body, contributes nothing to the literal union, and the trace id takes the source's `class` and `argv`. Fail-closed rules: malformed pair grammar; a trace id mapped more than once; one source consumed by more than one mapping; a mapped issue that is not bound; a mapped source absent from its body; a mapped trace id that also exists literally in any bound body. Ids without a mapping keep literal matching; the union is built in canonical numeric AC order. The full negative-path contract is pinned by `tests/unit/skills/published-argv-multibody-edges.test.ts`.

For an independently observed published-command replay, save `repro/published-replay.tsv` with the tab-separated header `ac_id, argv, base_sha, base_exit, head_sha, head_exit` (tabs in place of comma-space). Record one row per observed criterion, using the exact published argv, its checkpoint base, and the current committed head. Run the reviewed command in the isolated reproduction workflow. The checker matches the recorded base to the effective checkpoint manifest and the recorded head to the current HEAD before diagnosing a discriminating command that exited zero at both revisions. A command mismatch fails parity even when replay evidence is unavailable.

A checkpoint publishes its manifest after preparing the generated replay and test inventory. If generation fails, resolve the reported error and retry the checkpoint with the same inputs. Run `bash .opencode/skills/issue-tracer/scripts/repro-check.sh verify-generated --slug <slug>` to verify the generated artifacts and the frozen file bytes before replay. When amending a check's argv, expectation, or base, pass every affected path for that check in one invocation.

## Frozen --expect authoring rule (DISCRIMINATING)

A DISCRIMINATING check's frozen `--expect` must match the target assertion's OWN diagnostic — bun's `error:` line of that assertion, with its distinguishing Expected/Received payload — and must never be satisfiable by a premise failure of the same test. A title-only oracle (a pattern of the `(fail) <test title>` form) is forbidden: bun prints that line for ANY failure inside the named test, so a premise assertion that fails before the target assertion satisfies the oracle while the target behavior was never exercised. Anchor the pattern on the target assertion's `error:` diagnostic (for example its unique Expected value) so only the intended failure matches. The mutation-kill rule above governs attribution of mutation probes; this rule governs the frozen base-leg oracle itself. The skill's own tests prove the property and the rule's uniqueness (`tests/unit/skills/issue-tracer-oracle-authoring.test.ts`, `tests/unit/skills/issue-tracer-oracle-rule-uniqueness.test.ts`).

`checkpoint` enforces this for each DISCRIMINATING check whose frozen files include a Bun test file, when the check is new or changed (argv, expect, base or frozen bytes) or its placement changed. Placement is one rule for this gate and the generated replay: a frozen file is copied onto the base tree when it is absent at base or declared for the check in `repro/checkpoint.copies`; any other frozen file keeps its base bytes. For an unchanged check, the gate runs again when a frozen file that exists at base with different bytes is now placed differently from the `--frozen-copy` flags of the published `repro/replay-base.sh`, or when there is such a file and that script has no line for the check. The gate reads and verifies every frozen file. It runs the frozen bytes of each Bun test file in a disposable worktree at the base commit, with the other files placed by that rule, removes the target (the last `expect`/`assert` call written in each `test()` block, so an assertion in a helper or after the target makes the check be rejected) and then premises in turn, and rejects an `--expect` that any remaining failure satisfies. It is a source-level heuristic, not a proof: write the target as a plain `expect(...)` or `assert.*` call in the `test()` block (typed `expect<T>(...)`, destructured asserts and helper targets are not recognised), and every frozen Bun test file must fail at base. It fails closed on: no repository root or base worktree, unreadable frozen bytes, a load failure (a missing module or a missing named export), a timeout, a passing probe, or no `expect`/`assert` call inside a `test()` block. For a Bun test check an `--expect` of `-` is rejected. The gate does not run for checks without a Bun test file, it cannot see a class-only change, and it compares against the trace's own `checkpoint.manifest` and `replay-base.sh`. After the gate, `checkpoint` also refuses a DISCRIMINATING check, changed or not, whose frozen Bun test file exists at base with different bytes and is not declared; declare it in `repro/checkpoint.copies`. A file with equal bytes needs no declaration.

## Causal evidence and falsifiers

Negative-evidence checks must identify the target assertion and its expected failure reason. Run a pristine control under the same conditions and require the intended result to differ. Treat producer guards, skips, crashes, and unrelated assertion failures as invalid evidence. When editing a probe that supplies negative evidence, execute its falsifier before accepting the edited probe. Keep mutation probes isolated from concurrent checkouts and replays.
