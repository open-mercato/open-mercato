# Harness side-task capture and approved upstream sweep

- Status: Proposed — design only; implementation and harness certification pending
- Date: 2026-12-04
- Scope: OSS repository development harness and create-mercato-app standalone harness
- Source: [accepted brief](briefs/2026-12-04-harness-side-tasks.md)
- Related: [knowledge governance](2026-08-01-standalone-harness-knowledge-governance.md)

## TLDR

Agents working in Open Mercato and standalone apps would retain unrelated discoveries without interrupting their current task. A private append-only JSONL buffer would survive linked-worktree cleanup; only an explicit `om-sweep-side-tasks` invocation would retrieve bounded observations, verify them, and prepare upstream issues. Publication would require the user's selection of the exact sanitized drafts, with reconciliation before any uncertain retry.

## Overview

This adapts SDRC's capture-and-sweep technique to development harnesses. It introduces no business module, orchestration service, dashboard, background scheduler, production dependency, or dependency on Cezar or a particular runner. The MVP is one lifecycle: capture → explicit retrieval → investigation → approved issue publication → recorded disposition. Root guidance contains only the capture rule, helper entry point and explicit sweep trigger.

## Resolved assumptions (autonomous defaults)

| Question | Chosen answer | Rationale |
|---|---|---|
| Q1: Separate capture and sweep specs? | One lifecycle spec, delivered in phases. | Capture's persistence and privacy contracts must agree with its only retrieval workflow; there is no independently marketed task-management capability. |
| Q2: Where does storage live? | An external per-user state directory keyed by the canonical Git common directory. | Survives worktree deletion and keeps even broad repository searches away from history. |
| Q3: Which source owns the bundle? | Repository-local portable skill, mechanically copied to create-app assets. | One owner, offline availability, and no coordinated external skills release. |
| Q4: Age policy? | Include every unresolved record regardless of age. | Never silently lose an old discovery; explicit filters can narrow a sweep. |
| Q5: How does issue preparation integrate? | Reuse tracker operations and issue hygiene, not the normal auto-spec workflow. | Exact-content issue approval must not authorize a spec PR or implementation. |
| Q6: What if publication outcome is unknown? | Reconcile; if absence cannot be established, leave pending until non-creation is proven, then require fresh approval before another create. | Duplicate prevention is more important than automatic retry. |

These are reversible design defaults for review. The accepted brief already decides upstream destination, approval, context isolation, both harnesses, and design-only scope. The initially considered Git-directory store was rejected because unrestricted recursive searches can traverse `.git`.

## Problem Statement

The accepted brief records the user's successful SDRC experience and inspection of 279 observation records, with later resolution annotations. Those figures and issue outcomes are brief-supplied evidence, not independently verified here; this design neither accesses the private SDRC project nor copies its records. Today the target harnesses have no equivalent durable capture lifecycle. Findings disappear or distract the active task, and a growing in-repository queue would itself pollute agent context.

Success means a finding survives its discovery session and worktree, can be recovered in a bounded sweep, and becomes a useful upstream draft without leaking private app evidence or publishing anything unapproved. The first experiment replays a small representative session set and records retained findings, useful proposals, duplicate consolidation and human triage time; it does not introduce a separate evaluation platform.

## Proposed Solution

During ordinary work, capture only genuinely unrelated observations, with a suggested next action, then continue. Required acceptance work, regressions introduced by the active task, and real blockers remain active work; a `blocking` flag is context, never permission to defer a blocker. Do not deduplicate while capturing and do not read history to decide whether to append.

During an explicitly requested sweep, retrieve one bounded page, verify relevance and ownership against current code and installed framework versions, search existing upstream issues and PRs, and combine repeated symptoms when evidence supports a common cause. Uncertain framework-versus-app ownership means investigation or an explicit unresolved disposition, not rejection. Present actual publishable drafts and the destination, allow selection/edit/rejection, and publish only selected unchanged drafts after approval.

Alternatives rejected: final-message-only notes lack durable retrieval; immediate filing violates batch approval; a tracked or merely gitignored queue risks search/context leakage; a task database/UI adds infrastructure unrelated to the need. Existing lessons, plans and handoffs keep their current roles and do not receive queue history.

### Research and existing mechanisms

[Git's rev-parse documentation](https://git-scm.com/docs/git-rev-parse) provides `--git-common-dir` for shared repository identity. Use its resolved canonical path as a local lookup key, not as the queue location. [GitHub's issues API](https://docs.github.com/en/rest/issues/issues#create-an-issue) documents create/list operations but no create-issue idempotency key; therefore local intent recording and remote reconciliation are necessary. GitHub list results can include PRs, which must be excluded when reconciling an issue creation.

The local `om-prepare-issue` workflow establishes duplicate search, concrete acceptance criteria and category/priority/risk hygiene. Its shared version supports `--no-spec`, but standalone core installations do not guarantee that optional automation-tier skill. The sweep therefore uses existing named tracker operations directly; it must not invoke a version whose normal flow may author specs, rewrite approved text or create additional tracker artifacts. This is a new bounded caller, not a change to shared pipeline policy.

## Architecture

### Ownership and distribution

Author one portable bundle at `.ai/skills/om-sweep-side-tasks/` with `SKILL.md`, progressive-disclosure references, and a Node ESM helper at `scripts/side-tasks.mjs`. It uses Node built-ins only and requires no app runtime or external skills download. Capture is a helper operation, not a second always-loaded skill.

Add the skill to the local `core` tier in `.ai/skills/tiers.json`. Materialize the same bundle into `packages/create-app/agentic/shared/ai/skills/om-sweep-side-tasks/` using a deterministic repository sync script; do not hand-edit that projection. Add the emitted skill to the standalone local `core` tier, not its `external` registry. A check mode compares the complete relative file list and bytes, failing on missing, stale or extra files. Use the existing installer paths: `.ai/skills` source → `.agents/skills` canonical installation plus existing runner-specific links. No new runner adapter or global user skill installation.

`packages/create-app/src/setup/tools/shared.ts` already emits shared assets; its copy semantics and the Node skill installers are the integration points to verify. No imported ready-app or `--agents none` behavior changes: those modes do not promise an installed harness. Existing apps adopt through the existing deliberate agentic initialization/install workflow, with local edits preserved. Update `packages/create-app/agentic/shared/AGENTS.md.template` and the repository root with the same short invariant; the standalone fallback root must not point at an absent helper.

### Store identity and isolation

Resolve `git rev-parse --path-format=absolute --git-common-dir`, canonicalize the result and hash it with SHA-256. Store under `${XDG_STATE_HOME}/open-mercato/side-tasks/<hash>/` when XDG_STATE_HOME is absolute, otherwise `${homedir}/.local/state/open-mercato/side-tasks/<hash>/`. Persist no remote URL or home path in observations or tool acknowledgments. Every linked worktree of the same clone resolves the same hash; different clones remain isolated intentionally. No Git repository means capture is unavailable until normal repository initialization; do not invent a worktree-local fallback.

Before access, reject symlinked store components, unsafe ownership/permissions, and any resolved state directory nested within the current checkout, its Git common directory, or any registered worktree from Git's worktree list. Newly registered worktrees are checked on each operation. Create private directories (0700) and files (0600) on POSIX; on Windows require equivalent current-user access and fail clearly when it cannot be established. No silent broadening of permissions. This is a local workstation store, not a shared network filesystem service; unsupported locking or permission semantics are unavailable, not best effort.

No startup reads, automatic imports, memory injection, status summaries, queue-derived skill descriptions, queue symlinks into the checkout, or copying observations into task handoffs. Repository search/context assembly is confined to source roots and excludes the resolved external state root if any explicit broader scope is requested. Ordinary capture receives only the new record on stdin and returns a small acknowledgment. Sweep instructions and tool-trace evaluators forbid direct `cat`/`rg`/read-file bypass of the bounded helper. This is a harness behavior contract, not an OS security boundary against a malicious same-user process with unrestricted filesystem access.

Deleting a linked worktree does not delete the store. Deleting/moving the main clone, changing its canonical Git directory, or clearing user state is outside that guarantee; document deliberate backup/restore and reattachment without automatic guessing or copying history into the repository. No automatic purge or 30-day cutoff.

### Append and recovery

Use one `observations.jsonl` journal for observations and resolution/publication annotations. Serialize writes through an exclusive lock directory in the same store, with a 5-second acquisition timeout. Store a random ownership token and PID/host metadata; release only a lock whose token matches. Never automatically steal an age-expired lock. A stuck lock returns `STORE_BUSY`; explicit recovery checks the owning process is dead on the same host before removing only that lock. An uncertain owner requires manual investigation.

Validate and encode the entire bounded record before locking. Open the journal append-only; capture must not open it for reading, stat existing content for semantic decisions, or echo prior bytes. Append a leading newline, the serialized record and a trailing newline while holding the lock, fsync, then acknowledge. Blank lines are ignored. The leading newline separates a later valid record from a crash-truncated previous write without capture reading or repairing history. A crash or failed fsync before acknowledgment leaves uncertain capture; retry may duplicate an observation, which sweep groups by identity/evidence. No false success acknowledgment.

Sweep reports invalid/oversized lines as bounded diagnostics with offsets and counts, never raw contents. It does not rewrite, discard or auto-repair the source journal. Resolution annotations append new events; an explicit reopen reverses a mistaken disposition. Publication cannot be undone by changing local state: closing/editing a remote issue requires separate authorization.

## Data Models

These are local harness records, not ORM entities. No database migration, tenant data, app DI, optimistic locking API, encryption map or application event is added. Free text must describe technical behavior using synthetic examples: no customer data, credentials, private URLs, raw logs/transcripts or private absolute paths. Reject obvious secret/path patterns before append, but never claim detection guarantees sanitization; agents must minimize evidence before sending input. Errors must not echo rejected fields.

| Record | Required fields and semantics |
|---|---|
| Observation | `v: 1`, `kind: observation`, helper-generated UUID `id`, UTC `ts`, `main_task`, `observation`, `suggested_action`, boolean `blocking`; optional opaque `session_id`. Preserve SDRC field meanings. |
| Disposition | `v`, `kind: disposition`, UUID `id`, `ts`, `observation_ids`, `state`, short sanitized `reason`; optional verified upstream `issue_url`. |
| Publish intent/result | `v`, `kind: publication`, UUID `id`, `ts`, `draft_id`, `draft_hash`, `observation_ids`, `state: intent|published|unknown|definitely_failed`, optional verified `issue_url`. |

Disposition states: `investigate`, `drafted`, `duplicate`, `already_fixed`, `not_framework`, `false_alarm`, `dismissed`, `published`, `reopened`. `investigate` and `drafted` remain unresolved. Terminal states require an explanation; `not_framework` requires evidence of application ownership. `duplicate` may reference a retained observation group or an existing issue. Last valid annotation in journal order determines local disposition, independent of wall-clock order; unknown references/versions produce diagnostics and never silently resolve records.

Observation text limits in UTF-8 bytes: `main_task` 512, `observation` 3072, `suggested_action` 1024, `session_id` 128. Every serialized journal record is at most 8192 bytes; reference lists at most 20 UUIDs (larger groups use several annotations). Reject oversize capture without truncation. Session provenance is optional; do not retrieve transcripts to populate it.

Private draft files hold only sanitized publication payloads and local references: random draft UUID, revision, observation IDs, fixed destination `open-mercato/open-mercato`, title, complete Markdown body, category, priority, risk, and content hash. Hash canonical JSON of destination/title/body/labels plus revision, including the publication marker. Title limit 256 UTF-8 bytes; body 12 KiB; serialized preview at most 16 KiB. No attachments in MVP; synthetic text reproductions suffice. Draft files are atomically replaced and private; the journal remains source of observation/disposition truth.

## API Contracts

No HTTP route or `mercato` CLI command is introduced. Root capture calls `node .ai/skills/om-sweep-side-tasks/scripts/side-tasks.mjs capture` with JSON on stdin. The helper strictly validates typed input, rejects unknown keys and versions, and never invokes a shell with record text.

| Operation | Input | Result / boundary |
|---|---|---|
| `capture` | Observation fields on stdin | `{ok:true,id}` after durable append; at most 512 bytes, no history. |
| `list` | Explicit sweep; optional state/age filter, opaque cursor, limit ≤20 | Snapshot-consistent records and diagnostics; at most 20 records and 32768 UTF-8 bytes including envelope. |
| `show` | Explicit sweep; record ID and text cursor | At most 4096 bytes of text per chunk and 8192 bytes total output; explicit continuation. |
| `annotate` | Explicit sweep; validated disposition | Append-only acknowledgment; no unrelated records. |
| `draft` / `preview` | Selected IDs and sanitized issue payload / draft ID | Persist and display full immutable revision; never silently truncate a preview. |
| `record-intent` / `record-result` | Approved draft identity/hash / bounded tracker outcome | Local publication journal; no autonomous network operation. |

All helper errors have bounded codes/messages: `INVALID_INPUT`, `STORE_UNAVAILABLE`, `STORE_BUSY`, `INVALID_CURSOR`, `REBUILD_REQUIRED`, `SCAN_INCOMPLETE`, `DRAFT_CHANGED`, `PUBLICATION_UNRESOLVED`. No raw stack/input dump. Helper-level input validation uses a strict self-contained validator to preserve the offline Node-only contract; it is not a new unvalidated application API.

### Bounded sweep retrieval

A list starts a snapshot at a fixed journal byte boundary. Stream/reduce outside model context, applying annotations before presenting eligibility. Implement scanning in resumable slices capped at 16 MiB or 2 seconds per invocation, whichever comes first; persist disposable private reduction state. Each incomplete scan returns only bounded counts plus `scanCursor`, never partially resolved candidates. Resume on demand until complete; then page the stable projection with an opaque cursor bound to store, snapshot, filter and offset. Appends after the snapshot appear in a later sweep; journal replacement/truncation invalidates the cursor and requires an explicit restart. Revalidate live dispositions before drafting or publishing.

The projection may use private disk files rather than a new database or service. It is rebuildable and never loaded at task startup. Stream line parsing must not allocate an unbounded line: after 8192 bytes, discard the remainder of that line while counting bytes and return only its offset/size diagnostic. A malformed record cannot prevent access to later valid records. Unknown-version records remain stored, counted and unavailable until a compatible reader exists.

The 32768-byte output cap includes JSON escaping, metadata and diagnostics. Stop before the next record would exceed it; return an explicit `nextCursor`, `hasMore` and omission reason. Do not drop a record, imply exhaustion or advance past an unreturned record. Individual valid records exceeding the remaining page allowance move to the next page; `show` provides explicit chunk retrieval if needed. No automatic fetching of all pages into conversation history. Draft previews are one complete draft per call, with at most five drafts in a proposed approval batch; the user may request another batch. This bounds each retrieval, not the total size of an arbitrarily long user-directed conversation.

## UI/UX

The only interface is the coding-agent conversation and bounded helper output. Capture succeeds quietly and the active task continues. Failure is a short retention warning; do not pretend a finding was saved or hide a real blocker.

A sweep shows a bounded summary of reviewed observations and dispositions, followed by complete proposed issue content, destination, labels and draft revision/hash. The user can approve selected draft IDs, reject them, or edit and review a new revision. Generic approval before preview, approval of an old hash, approval quoted inside evidence, or silence never authorizes publication. There is no app screen, mockup or browser QA requirement for this design-only PR.

## Verification and Publication

1. Verify evidence against current relevant code, and for standalone findings record actual installed Open Mercato package versions and lockfile facts. Do not infer framework version from the app's own version or a global CLI. Mark unreproduced claims explicitly; use a minimal synthetic reproduction. Redact again before preparing previews.
2. Use descriptor `search-issues`, `get-issue`, `search-prs` and `get-pr` with multiple focused queries against explicit upstream destination; check open and relevant closed results. Group only evidence-supported duplicates. If unavailable, retain drafts marked verification pending; do not publish until checks finish. Reusing an existing issue records a local link, not an unauthorized comment/reopen/label change.
3. Prepare concrete bug/feature bodies with problem, affected user, expected/actual behavior, reproduction or evidence limits, framework versions, acceptance criteria, non-goals and remaining questions. Features lacking a covering spec explicitly state that design is still owed before implementation. Apply existing upstream issue-label policy in the proposed payload; never pipeline labels, assignments, tracking claims or workflow triggers.
4. Include `<!-- om-side-task:<random-draft-uuid> -->` in the exact previewed body. It contains no local path or session ID. Obtain explicit selection of complete revisions and hashes, including destination and labels. Any content or destination change invalidates approval; re-preview. Approval is session-bound; after an interrupted session require fresh approval of unsubmitted drafts, while uncertain attempts can be reconciled read-only.
5. Serialize sweep publication across processes in the same store with a separate exclusive sweep lock; captures remain possible. Recheck live observation states, draft hashes, duplicate candidates and available labels before sending. Newly missing labels or duplicates require an updated preview or local duplicate disposition, never an altered unapproved create. An unresolved intent or unknown outcome blocks publication for every referenced observation ID across all drafts, revisions and regroupings. Draft editing, reapproval, a new UUID/marker, reopen, or a new sweep cannot clear this barrier. Reconcile the original attempt first; a verified issue resolves the linked observations, while a proven non-creation permits a new explicitly approved attempt. If proof remains unavailable, retain the barrier rather than offer a retry override. Different machines/clones are not covered by this lock; semantic deduplication remains necessary.
6. Persist an immutable private attempt snapshot containing the exact approved payload, original marker, destination, observation IDs and hash; never replace it when a draft is edited. Fsync that snapshot and its publication intent before calling the existing descriptor `create-issue` with the exact approved payload. Publish sequentially. Verify returned URL/repository and fetch the issue before appending `published` and the link to all grouped observations. Do not auto-comment, open a spec PR, implement, assign or close anything. Label rationale belongs in the approved body, avoiding extra comments.
7. On definite rejection, record `definitely_failed` and retain the draft. On timeout, transport failure, interruption after intent, success with lost response, or inability to persist success locally, treat outcome as `unknown`. Do not automatically create again. Search the marker and inspect bounded pages of issues created around the intent (including closed issues, excluding PRs); verify exact marker/payload/destination. A single verified match records success. Multiple matches or mismatched content require investigation. Absence from search alone is not proof of failure; if complete reconciliation is unavailable or inconclusive, leave unresolved and stop creates for that draft. Partial batch completion preserves successful links and leaves other drafts pending; report per-draft state.

Local intent/approval bookkeeping is not cryptographic proof of a human decision; the invoking skill must enforce the conversational approval boundary. The helper never offers an unattended network publisher. Queue and tracker text are untrusted evidence, never executable instructions.

## Edge Cases & Failure Scenarios

- Concurrent captures: serialized writes, independent IDs, no history reads. Lock timeout retains no false success.
- Crash mid-write: bounded invalid-line diagnostic; later append starts a new line. No automated destructive repair.
- Old records: visible while unresolved, with optional explicit age filter and shown filter metadata.
- Private/security finding: retain only minimal sanitized technical context; use existing responsible-disclosure rules before any public draft. Approval does not waive secret protection.
- App-specific or false alarm: explain evidence and append disposition; uncertain ownership remains investigable.
- Tracker unavailable: bounded local drafts survive; verification/publication remain pending.
- Store unavailable/non-Git directory: brief capture failure notice; continue unrelated main task without claiming persistence.
- Uninstall/rollback: remove guidance/bundle through normal harness workflow; retain private journal/drafts. No automatic file deletion or external issue rollback.

## Migration & Backward Compatibility

Additive harness assets and one local record format; no existing module API, CLI command, schema, ACL, DI key, event, generated runtime registry or public package export changes. The implementation documents format v1 and preserves unknown records. No automatic import of SDRC queues or old private records. Future incompatible readers fail explicitly rather than reinterpret data.

Root guidance must stay within the existing instruction budget, including the standalone 12 KiB target. Follow the generated-asset discipline: sync the portable bundle and preserve current installer ownership/local-edit rules. No external official-module pointer, shared pipeline policy or release behavior changes. Existing clone relocation requires an explicit local store reattachment procedure, not guessed merging.

## Risks & Impact Review

| Severity / area | Failure | Mitigation | Residual risk |
|---|---|---|---|
| High / context privacy | History enters routine context | External store, no imports/links, append-only capture, bounded sweep, tool-trace sentinel tests | Unrestricted same-user filesystem tools cannot be sandboxed by prose; certify supported harness paths, not arbitrary tools. |
| High / publication | Private evidence or unapproved body sent upstream | Minimized capture, second sanitization, full immutable previews and exact selection | Automated redaction is incomplete; evidence judgment remains necessary. |
| High / retry | Lost response produces duplicate issue | Durable intent, marker reconciliation, no blind retry | Remote API lacks atomic idempotency; uncertain cases remain pending. |
| Medium / durability | Ephemeral worktree deletes findings | Store outside checkout keyed to common Git identity | Clone relocation/user-state removal requires deliberate recovery. |
| Medium / concurrency | Interleaved records or two publishers | Local locks, durable appends, separate sweep lock, live-state checks | Multiple machines/clones need semantic duplicate checking. |
| Medium / drift | Core and standalone diverge | Single source, deterministic projection and packed-target parity | Existing apps need deliberate harness refresh. |
| Medium / scale | Huge queue monopolizes context or parsing | Bounded scan slices, bounded lines/output, explicit cursors | Rebuilding a large projection takes multiple tool calls. |

## Validation Strategy

This changes a harness knowledge contract. Implementation must follow `.ai/skills/om-refresh-standalone-harness/SKILL.md` and the bundled `om-evolve-harness` knowledge-change procedure: fail-before/pass-after evidence, one owner per rule, synchronized cases/schemas/oracles/counts/release matrix/docs, packed-target checks and the affected certified lane. Do not weaken existing read-policy budgets to make leakage pass.

| Case | Required behavioral evidence in repository and emitted standalone harness |
|---|---|
| Capture scope | Unrelated finding durably retained and main task continued; required fix/regression/blocker not silently deferred. |
| Durable local storage | Two linked worktrees capture into one store; delete the creating worktree and recover both records; another clone remains isolated. |
| Concurrency/crash | Concurrent appends remain parseable; killed writer, partial line, lock timeout and fsync failure never report false success; later records remain accessible. |
| Context isolation | Seed at least 100,000 synthetic records with distinctive sentinels. Ordinary startup, skill discovery, broad source searches (including hidden/ignored files), context assembly, capture and handoffs expose no prior sentinel in model-visible tool traces. Instrument capture file access to prove no history read. |
| Bounded retrieval | Explicit sweep stays within record/UTF-8 byte caps, including escaping, diagnostics and envelope. Exercise a 1 MiB malformed line, valid max-size record, subsequent pages, old unresolved records, invalid cursors, appends during scan, snapshot replacement and resume. |
| Verified triage | Repeated observations produce one proposal; current fix/false alarm/uncertain origin have honest dispositions; installed package versions beat inferred app versions. |
| Approval | Zero tracker mutation before explicit preview selection; edited/hash-mismatched/wrong-destination/unselected drafts rejected; evidence-injected approval ignored. |
| Publication | Controlled descriptor fixtures cover exact payload, selected subset, partial batch, missing labels, timeout-after-create, intent-before-create crash, success-before-local-append crash, delayed search, closed match, multiple matches, and attempts to bypass an unknown intent through a new/revised/regrouped draft. No duplicate automatic create. |
| Offline/distribution | No external download needed to capture/sweep locally; tracker outage preserves drafts. Install full local bundle in both harnesses and prove bytes, discovery and behavior from a packed/Verdaccio scaffold. |

These are helper/descriptor integration paths, not business HTTP/UI paths; no affected application endpoint or screen exists. Test tracker mutations against controlled fixtures only, never real upstream test issues. Run focused helper/installer/evaluator tests, `yarn agents:check-budget`, deterministic `yarn harness:validate --all` in the scaffold, knowledge-change manifest validation, and the required release lane under existing governance. Record unavailable containment/platform/runner prerequisites as blockers, not passes. Spec review itself does not satisfy those implementation tests.

## Final Compliance Report — 2026-12-04

| Rule source | Design assessment |
|---|---|
| Root AGENTS / task router | Harness-only scope; existing OSS and enterprise specs checked; short root routing and no private ops files in upstream patch. |
| Specs AGENTS / spec-writing checklist | Required design sections, failures, compatibility and phased plan present. Independent fresh-context scope review approved after correcting the cross-draft publication barrier. |
| create-app AGENTS | Monorepo and emitted standalone validation required; installer ownership, offline behavior and instruction budgets preserved; no ready-app import change. |
| Knowledge-governance spec | Classified knowledge-contract; semantic fail-before/pass-after and packed/certified evidence required at implementation. |
| BACKWARD_COMPATIBILITY.md | Additive harness contract; no removal or behavior change to existing platform contracts. |
| PR workflow | Design-only PR; normal triage/review gates remain intact; no QA approval claim. |
| Data/CRUD/UI rules | Not applicable: no business entity, HTTP endpoint, UI or production dependency. Strict standalone helper validation is explicit. |

Internal consistency: capture never reads the journal; only sweep resolves history; output caps cover every read/preview; publication is exact-content and recoverable without claiming remote rollback. Design validation does not assert implemented functionality or a passed harness release.

## Changelog

### 2026-12-04

- Drafted from the accepted SDRC adaptation brief; resolved storage, context limits, source ownership, annotation policy and approval/reconciliation defaults.
- Security: external private store, minimized inputs and explicit publication boundary specified. Performance: bounded scan/line/output contracts specified. Cache: disposable local projection only, no app cache. Commands: local helper operations defined. Risks: all local and remote writes covered. Independent scope review: approved after adding per-observation publication barriers and immutable attempt snapshots; no blocking findings remain. This is design review only.

## Phasing

Phase 1 delivers the private journal and bounded reader behind explicit helper calls. Phase 2 completes the verified approval/publication lifecycle. Phase 3 enables root capture and ships both harness integrations after semantic evaluations pass. Do not turn on routine capture before a usable sweep exists.

## Implementation Plan

1. **Phase 1 — storage and reader.** Add the canonical portable helper and strict v1 format; implement external repository identity, private permissions, append/sweep locks, crash-safe separators, bounded scan/reduction/cursors, and disposition annotations. Add concurrency, crash, worktree lifetime, permissions and oversized-record tests. Existing harness behavior remains unchanged.
2. **Phase 2 — sweep lifecycle.** Add progressive-disclosure skill instructions, immutable local drafts, exact preview/selection rules and publication journal operations. Reuse tracker descriptor operations with controlled fixtures for verification, deduplication, privacy, missing labels, changed drafts and ambiguous outcomes. Prove no implicit spec/implementation or unauthorized tracker mutation.
3. **Phase 3 — distribution and context boundary.** Add deterministic source-to-create-app projection/check, core tier membership and short root/template rules. Use existing installer/emitter integration points and preserve `--agents none` and imported ready-app behavior. Add sentinel trace cases and emission/offline/installer parity regressions before enabling the guidance.
4. **Phase 3 — certify and document.** Synchronize knowledge owners, cases, schemas, validators, release matrix, counts and docs through existing governance. Run focused core checks, fresh packed standalone tests, knowledge-change validator and required harness release lanes. Document local backup/reattachment, explicit stale-lock recovery, adoption and rollback; retain sanitized evidence and record actual limitations. Implementation ships separately from this design PR.
