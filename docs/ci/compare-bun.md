# Offline Bun evidence comparison

Run `python3 -B scripts/ci/windows-container/compare-bun.py /trusted/round.json`
with unmodified GitHub artifact ZIPs next to the manifest, named `<archive-id>.zip`.
The tool reads local bytes only. Redirect stdout to a fresh file and check the exit
code: **0** complete coverage within the declared scope, **1** invalid or
missing evidence, **2** coverage blocked. `provenance` maps each structured key
(surface, owner, child file, title components) to job IDs and statuses. The two
workflows must have distinct run IDs and the same attempt number.

## Stable unit cases

Any scope containing `unit` requires Windows container, native Linux and
native Darwin, plus native Windows if declared. Reduced unit comparisons
are invalid (exit 1), not qualifying diagnostics. Other lanes by themselves
provide no unit evidence.

Run the checker from a separately reviewed revision. Its `STABLE_UNIT` keys
pin both top-level tests in `tests/unit/ci/native-bun.test.ts` (reviewed blob
`64e9b8f78e40b5a58ce3aa3ca7976d79c3902a46`). Each must appear exactly once in
`cases`, never in `osPairs`, and pass once on every required leg. Change these
keys only after explicit source review, never by regenerating them from results.
This protects only those siblings; it does not establish completeness of the
remaining baseline or qualify a workflow.

## Optional reviewed unit OS pairs

Omit `osPairs` for strict all-pass comparison (`paired` is zero). Only for
`lanes: ["unit"]` with native `linux` and `darwin` plus Windows container
(and native `win32` if declared), the trusted collector plan may include a
nonempty `osPairs` array. Freeze it independently before examining outputs.
Each rule has exactly these fields:

* `file`, `title`: exact unit owner path and title component array, unique in `cases`.
* `skip`: nonempty list of distinct leg IDs expected to report exactly one skip.
* `requirePass`: one declared leg outside `skip` that must record a unique
  ordinary pass. Leg IDs are `container:win32` or `native:<platform>`.
* `reason`: nonblank reviewed justification, not an inferred runner message.

All other legs must also pass exactly once. A stale skip designation, missing
row, duplicate, retry, TODO or substituted identity blocks coverage. `nonpass`
includes deviations from the reviewed outcome. `pairedCases` lists satisfied
rules, counted once each in `paired`, never in `direct`. No rules ship by default.

## Trust boundary

The manifest must come from a trusted collector, **not** the reports. Freeze the
scope and case baseline independently before reviewing outcomes; bind each job
and upload to the round from verified run/attempt metadata, checkout logs and
successful mandatory steps. The comparator does not authenticate that collector,
query Actions, derive a baseline from the intersection, or qualify a workflow.
Do not infer `lossless: true` from the absence of visible redactions. Require the
reviewed producer and a successful capture at the verified checkout. Every
`bunTestReceipt` must have a boolean `lossless: true` in the SHA-256-bound body.
The container rejects invalid UTF-8, replacement characters and names changed by
redaction before publishing that owner's identities. PowerShell checks the proof
before appending the footer. The offline reader checks it again for every owner,
even when the manifest asserts losslessness. Legacy streams and partial uploads
cannot qualify. Never publish raw JUnit, unredacted names or hashes of lost names.

This covers the decoded names in the pinned Bun JUnit report through the retained
JSONL bytes, not transformations before Bun wrote that report. It does not prove
completeness, uniqueness, runtime, checkout tree or job/upload bindings. Require
those separately; the stream digest is not authentication.
The comparator cannot repair existing incomplete artifacts or quarantines.

Native unit and integration sidecars require `terminal`: the drained stderr
byte count (`bytes`) and the actual final Bun summary (`lines`, at most 256
ASCII characters after SGR and CRLF normalization). The diagnostic row commits
`nativeTerminalSha256` over compact UTF-8 JSON `[stderr, bytes, lines]`; the
sidecar still hashes the complete report. No raw tail is uploaded. The verifier
requires agreement with visible stderr and JUnit cases. Only a full 65,536-byte
prefix with observed overflow can lack the footer. Missing proof, older reports
and retries are not eligible. These digests bind the two artifacts; they do not
authenticate an untrusted producer.

## Manifest v1

`tests/unit/ci/check-bun-pair.py` constructs executable examples. Fields:

* `schemaVersion: 1`, `repository` (owner/repo), `event` (pull_request, push or
  merge_group), integer `pr` for pull requests, `round` (nonempty string),
  `head`, `base`, actual `checkout` and `tree` (lowercase full Git IDs),
  `bunVersion` (1.3.13), `bunRevision` (full Bun.revision), `workflowPins`
  (object mapping `container` and `native` to the reviewed full workflow SHAs).
* `lanes`: nonempty subset of unit, integration, checks. `nativePlatforms`:
  required counterparts (linux, win32, darwin) for every declared lane. Use
  separate manifests for different platform requirements; require all intended
  scopes externally. Do not drop failed or skipped jobs from the scope.
* `tracked`: source checkout's tracked `.test.ts` paths; `discovered`: independently
  discovered unique files for the declared lanes, repo-relative with `/` separators.
  `cases`: object keyed by receipt owner, each value a nonempty array of
  `[file, [titlePart, ...]]` pairs. Preserve every case including multiplicities.
  Repeated names block even when the observed cardinality matches. Unit and
  integration owners are filenames. Checks owners are `surface:security/security-tests`,
  `surface:smoke/smoke-tests`, and `surface:php-validation/<repo-relative test file>`.
  Native-only guidance in the smoke ZIP is validated but earns no coverage credit.
  The same applies to the automount check in the ZIP from macOS unit shard 1.
* `jobs`: one record per required job. `leg` = container or native; `surface` =
  unit, integration or checks for container; unit, integration, security, smoke or
  php-validation for native. Integer `shard` starts at 1 (six container and ten
  native unit shards, otherwise 1). `platform`, `arch`, `cwd`, `workflow`
  (GITHUB_WORKFLOW_REF), `workflowSha`, `run`, `attempt`, `job` (GITHUB_JOB),
  `jobId`, `checkout`, `tree`, `bunVersion`, `bunRevision`, `stepsPassed: true`,
  `complete: true`, `lossless: true`, `exitCode: 0`, `archives` (array of objects
  with `id` and lowercase `sha256` of the original ZIP). IDs and attempts are
  decimal strings. Include both native validation report and identity uploads
  for unit/integration. Unit inventory and assignment text files are mandatory.

## One-shot collector (trusted CI operator only)

From an independently reviewed checkout, use `python3 -B scripts/ci/windows-container/collect-bun.py /trusted/scope.json /trusted/new-round`.
Supply manifest v1 **without** `jobs`, adding `attempts` such as
`{"container":["11","1"],"native":["22","1"]}` (run and attempt strings,
example only). Pin both workflows to the reviewed checkout commit. Review the
producer, workflow and actions at that exact commit before supplying the pins;
GitHub logs are not independent authentication of arbitrary PR code. Do not run
the collector from an untrusted PR or put credentials in its workspace.

The collector makes only GitHub.com `gh api` GET requests against the public
ZaxbyHub/opencode-swarm repository. It requires successful exact attempts, the
same repository, ordered base/head parents for PR merges, the tested tree and its
complete tracked inventory, unique matrix jobs, checkout and runtime logs, and
successful required steps. For push/merge_group the head is the checkout and
base is its first parent. Native integration, security and PHP require Linux;
not every event schedules every scope. A skipped or missing counterpart blocks
that scope. The runtime step records only Git and job identifiers, Bun version
and full revision, platform, architecture and cwd. The upload action must bind
name, ID, URL and digest in the exact job log; the run-wide artifact list alone
cannot establish an attempt. A run in which an upload was retried is rejected,
because the artifact name appears twice in the job log, so it gives no evidence
credit. Original ZIP sizes and digests are checked again
before offline comparison. No raw logs are saved.

Only a complete comparison with exit 0 publishes `new-round/round.json` and
its ZIPs. Use a fresh destination under a trusted directory. Any other outcome
is **no credit**; there is no polling, fallback to latest, or legacy exception.
The collector does not qualify non-Bun gates, assign streaks or dispatch runs.

## Local regression

`python3 -B tests/unit/ci/check-bun-pair.py` requires Git, Python 3.10+ and the
pinned Bun and PowerShell 7.3+ (`pwsh`) on PATH. It runs real Bun producers in a temporary fixture checkout,
substituting only the Windows host assertions in a disposable Linux runner copy.
The capture test runs the workflow PowerShell with a local native replay of the
producer stream instead of Docker. Fixture metadata is test input, **not** evidence of Windows execution. No suite command,
non-Bun gate, cold-cache or streak policy is changed.
