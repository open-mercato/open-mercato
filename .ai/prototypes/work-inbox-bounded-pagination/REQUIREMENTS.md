# Bounded Work Inbox Pagination — Requirements & Story Map

Derived from [`.ai/specs/2026-11-22-bounded-work-inbox-pagination.md`](../../specs/2026-11-22-bounded-work-inbox-pagination.md), [`.ai/specs/enterprise/2026-11-22-agent-disposition-bounded-pagination.md`](../../specs/enterprise/2026-11-22-agent-disposition-bounded-pagination.md), [`.ai/analysis/pre-implement-bounded-work-inbox-pagination-8165.md`](../../analysis/pre-implement-bounded-work-inbox-pagination-8165.md), and the existing backend page at `packages/core/src/modules/workflows/backend/work-inbox/page.tsx`.

> **Authority & boundary:** This document is a review story map for the interactive prototype in `.ai/prototypes/work-inbox-bounded-pagination/`. It does **not** authorize runtime implementation, waive Phase 0 architecture/contract approvals (`Q1`–`Q4`), or authorize new rendered UI controls beyond the existing Work Inbox page. Where this prototype and the specification ever disagree, the specification wins.

## §1 Context & Open Decisions Under Review

Work Inbox (`GET /api/workflows/work-inbox`, `POST /api/workflows/work-inbox/next`, `/backend/workflows/work-inbox`) currently materializes each registered provider's full `offset + limit` prefix before merging and slicing in Node. PR #10300 proposes a provider-owned SQL key projection + request-local ordered union + bounded hydration without introducing a persisted `Task` table or schema migration.

Four Phase 0 decisions remain **unapproved proposals** (`NEEDS HUMAN CONFIRMATION`):

| ID | Proposal under review | Observable UX / operator consequence |
|---|---|---|
| `Q1` | Virtual ordered key union inside a request-local repeatable-read PostgreSQL transaction; hydrate only selected page keys (`≤ L` rows, independent of offset) | Deep pages (up to `offset = 100,000`, `limit = 50`) render with bounded hydration and a coherent per-request snapshot |
| `Q2` | Keep exported `list` API on legacy providers, but never call prefix-only providers from the bounded coordinator; exclude and report them in `meta.degradedKinds` + `meta.sourceIssues` (`code: 'bounded-pagination-unsupported'` or `'source-failed'`) | Existing degraded flash toast and `degraded` empty state fire for unsupported legacy providers as well as throwing providers; healthy sources still serve an exact page |
| `Q3` | Preserve `pagination.total` as exact candidate total (including diagnosable entity-hidden rows), narrow `diagnostics.entityHidden` to the current page with `scope: 'page'` and `candidateCount`, and compute `hasMore` from `offset + selectedCandidateKeyCount < total` | Admins see an `Alert status="information"` banner when a page is shorter than `pageSize`, and an `entity-hidden` empty state with `hasMore: true` on all-hidden pages; **open copy question:** current i18n text reads *"in this queue"* rather than *"on this page"* |
| `Q4` | Restore canonical order: priority (`extreme` → `high` → `medium`/unset → `low`), `dueDate ASC NULLS LAST`, `createdAt ASC NULLS LAST`, `id`, `moduleId`, `kind` (`COLLATE "C"`) | Interleaved `Workflow task` (`user_task`) and `Agent proposal` (`agent_disposition`) rows follow deterministic priority/due/age order (oldest first, fixing the `Infinity - Infinity = NaN` tie-break bug and enterprise `createdAt DESC` drift) |

## §2 Journey-Oriented Epics & User Stories

### Epic A — Interleaved & Deep-Page Queue Triage (`Q1`, `Q4`, `A1`, `A2`, `A3`, `A9`)

- **`US-A1` Browse canonically ordered interleaved work items**
  - *As a* queue operator viewing `/backend/workflows/work-inbox`,
  - *I want* workflow tasks and agent proposals interleaved in deterministic priority, due-date, and oldest-first creation order across both page 1 and deep pages,
  - *So that* urgent work always surfaces first and paging deep into a large backlog never duplicates, drops, or reorders items on ties.
  - **Acceptance criteria:**
    - Default filter state loads with `View = My Work` (`myWork=true`), `pageSize = 50`, and table perspective `workflows.tasks.list` (frozen extension spot).
    - Priority chips render icon + translated label + semantic status token (`Extreme` error/Flame, `High` warning/ArrowUp, `Medium` info/Minus, `Low` neutral/ArrowDown, `Unset` plain muted text — treated as priority rank 2 in sorting).
    - Status chips render icon + label + semantic token (`PENDING` Clock, `IN_PROGRESS` Loader, `COMPLETED` CheckCircle2, `CANCELLED` XCircle, `ESCALATED` AlertTriangle).
    - Items with absent due dates sort after dated items within the same priority (`NULLS LAST`) and break ties deterministically by `createdAt ASC`, `id`, `moduleId`, `kind`.
    - Keyboard traversal reaches filter controls, row menus, `Claim Next`, and pagination buttons with visible focus rings.

- **`US-A2` Navigate to deep pages up to the offset ceiling**
  - *As a* queue operator working through a high-volume tenant queue,
  - *I want* deep pages (e.g., Page 2,001 / `offset = 100,000`, `limit = 50`) to load bounded to the requested page without timing out or distorting totals,
  - *So that* deep queue inspection remains predictable within the `offset ≤ 100,000` ceiling.
  - **Acceptance criteria:**
    - Pagination footer renders exact candidate total (`Showing 100,001 to 100,050 of 100,412 results`) with `tabular-nums`.
    - Navigating beyond total returns zero rows, exact total, and `hasMore = false` without firing a degraded or error banner.
    - Requesting an offset above the accepted ceiling (`offset > 100,000`) returns HTTP `400` without executing provider reads or claims.

- **`US-A3` Claim the next highest-priority item and manage individual rows**
  - *As a* queue operator,
  - *I want* to click **Claim Next** or use row actions (`View Details`, `Claim Task`, `Release Task`, `Complete Task`, plus enterprise-injected `Review proposal`) with explicit confirmation dialogs,
  - *So that* I always take the canonically first claimable item and can recover cleanly if another operator claims it first (CAS conflict).
  - **Acceptance criteria:**
    - `Claim Next` (`POST /api/workflows/work-inbox/next`) evaluates the same canonical order as the list; if nothing is claimable it flashes info *"No claimable work available"*.
    - Role-queued `PENDING` tasks expose `Claim Task` → confirm dialog *"Are you sure you want to claim task '…'?"*; `IN_PROGRESS` claimed tasks expose `Release Task` → confirm dialog *"Release task '…' back to its queue?"*.
    - Enterprise `agent_disposition` rows keep their injected `Review proposal` action on the frozen `data-table:workflows.tasks.list:row-actions` spot.
    - Escape cancels confirmation dialogs; failed claims/CAS conflicts flash *"Failed to claim task"* and keep list state consistent.

### Epic B — Partial Degradation & Failure Handling (`Q2`, `A6`, `A8`, `A10`)

- **`US-B1` Continue working when one source is unsupported or failing**
  - *As a* queue operator when a legacy prefix-only provider (`bounded-pagination-unsupported`) or an errored provider (`source-failed`) is excluded,
  - *I want* healthy bounded sources to still display an exact, recalculated page accompanied by a clear partial-result warning,
  - *So that* one broken or unmigrated source never blocks triage or silently pretends the queue is complete.
  - **Acceptance criteria:**
    - HTTP 200 response excludes the degraded source from `meta.kinds` and `pagination.total`, lists it in `meta.degradedKinds` and `meta.sourceIssues` (registry identity + fixed code only, no SQL or raw errors).
    - Page flashes error *"Some work sources are unavailable; this list may be incomplete"* without leaking unentitled module names.
    - Surviving source rows re-fill the requested page cleanly (no mid-page holes).

- **`US-B2` Understand an empty queue when all admitted sources are degraded**
  - *As a* queue operator when every admitted source fails or lacks bounded pagination support,
  - *I want* an explicit *"This list may be incomplete"* empty state,
  - *So that* I am never misled into thinking *"Nothing is assigned to you"*.
  - **Acceptance criteria:**
    - `degraded` empty state (`AlertTriangle`) takes highest precedence over `entity-hidden`, `filtered`, and `no-relationship`.
    - Empty state names no provider kind or internal error string.

- **`US-B3` Distinguish shared database/system read failures from an empty queue**
  - *As a* queue operator during a shared PostgreSQL or transaction outage,
  - *I want* the Work Inbox to show a load error state rather than zero rows,
  - *So that* I know the queue failed to load and can retry safely.
  - **Acceptance criteria:**
    - Shared DB/transaction failure returns an error response (never HTTP 200 empty success) and renders DataTable's error state *"Failed to load the work inbox"*.

### Epic C — Page-Scoped Entity-Hidden Diagnostics & Role Variants (`Q3`, `A4`, `A5`, `A10`)

- **`US-C1` Inspect partial-page hidden-record diagnostics as an admin**
  - *As an* administrator (`workflows.tasks.view_all` or superadmin) viewing `All Work`,
  - *I want* an informational alert explaining why a page shows fewer visible rows than `pageSize` when some page candidates are attached to restricted records,
  - *So that* I can tell restricted records apart from missing tasks without leaking record contents.
  - **Acceptance criteria:**
    - When `entityHiddenCount > 0` and `rows.length > 0`, `Alert status="information"` renders above the DataTable with count-only copy (no record ID, binding, entity type, or reason code in UI copy).
    - Under proposed `Q3`, `diagnostics` carries `scope: 'page'` and `candidateCount <= limit`; `pagination.total` still counts all eligible candidates including hidden ones.
    - Prototype flags the copy review question in `.notes`: whether existing *"in this queue"* copy should be updated to *"on this page"* if `Q3` is approved.

- **`US-C2` Page past an all-hidden candidate page as an admin**
  - *As an* administrator landing on a page where every selected candidate is entity-refused while later pages still hold visible items,
  - *I want* the `entity-hidden` empty state (`EyeOff`) without a duplicate top alert banner, while pagination keeps **Next** enabled via `hasMore`,
  - *So that* I am not trapped on a blank page when visible work exists on page `N + 1`.
  - **Acceptance criteria:**
    - When `rows.length === 0` and `entityHiddenCount > 0`, the top `Alert` banner is suppressed (no double message) and `WorkInboxEmptyState` renders *"Some work is hidden from this account"*.
    - `pagination.hasMore` uses `offset + selectedCandidateKeyCount < total`, keeping pagination navigation active to reach page `N + 1`.

- **`US-C3` Experience fail-closed SQL scoping as a standard employee**
  - *As a* standard employee without `workflows.tasks.view_all`,
  - *I want* restricted records filtered out in SQL with no diagnostics emitted, and clear empty states distinguishing *"Nothing is assigned to you"* from narrowed filter matches,
  - *So that* restricted record counts never leak and clearing filters restores my personal queue.
  - **Acceptance criteria:**
    - `diagnostics` is absent for non-diagnosable callers.
    - Empty default `myWork=true` inbox renders `no-relationship` (*"Nothing is assigned to you"*); narrowing filters (e.g. `Status = Escalated`) render `FilteredEmptyResults` with a **Clear filters** action that resets to `{ myWork: 'true' }`.

## §3 Cross-Cutting Rules

1. **Design-system compliance:** All tokens come from `apps/mercato/src/app/globals.css` via `sync-tokens.mjs`. No hardcoded status colors or `dark:` overrides; status and priority badges always pair icon + label + semantic token.
2. **Synthetic data only:** Every user name, organization, order ID, workflow instance, and proposal in the prototype is fictional.
3. **No unauthorized UI expansion:** Screens mirror `packages/core/src/modules/workflows/backend/work-inbox/page.tsx` and `@open-mercato/ui` primitives. Any copy or metadata nuance raised by `Q1`–`Q4` is documented in `.notes` rather than silently added as unapproved UI.
4. **Honest interactive boundaries:** Navigation (`data-goto`), theme toggle, presentation mode, and anchored review comments (`comments.js`) are interactive locally; backend mutations (`Claim Next`, `Claim Task`, `Release Task`, pagination fetches) are illustrative and documented in `.notes`.

## §4 Screen Inventory

| Screen | Title | Spec / Story Coverage | Primary Review Focus |
|---|---|---|---|
| `s1` | Decision Matrix — Q1–Q4 & State Map | `Q1`–`Q4`, `A1`–`A10` | Read-first overview of open Phase 0 decisions and links to every screen |
| `s2` | Work Inbox — Page 1 (Canonical Interleaved Queue) | `Q1`, `Q4`, `A1`, `A2`, `US-A1` | Interleaved `user_task` + `agent_disposition` canonical order, filters, `Claim Next` |
| `s3` | Work Inbox — Deep Page (Page 2,001 / Offset 100,000) | `Q1`, `Q4`, `A1`, `A2`, `A7`, `US-A2` | Offset ceiling pagination, bounded hydration, `NULLS LAST` tie-break order |
| `s4` | Row Actions & Claim Confirmation Dialog | `A9`, `A10`, `US-A3` | Frozen `workflows.tasks.list` row actions (`Review proposal`), claim confirm dialog, `Claim Next` CAS note |
| `s5` | Partial Degradation — Unsupported Legacy / Failed Source | `Q2`, `A6`, `A8`, `A10`, `US-B1` | Error flash toast, surviving bounded page recalculated, `meta.sourceIssues` review |
| `s6` | All Sources Degraded — Empty State | `Q2`, `A6`, `A10`, `US-B2` | `degraded` empty state precedence (`AlertTriangle`, no kind leakage) |
| `s7` | Page-Scoped Entity-Hidden Banner (Admin View) | `Q3`, `A4`, `A10`, `US-C1` | `Alert status="information"` on shorter-than-pageSize page, `scope: 'page'` copy review |
| `s8` | All-Hidden Page with `hasMore: true` (Admin View) | `Q3`, `A3`, `A4`, `US-C2` | `entity-hidden` empty state (`EyeOff`), no duplicate banner, Next Page enabled via candidate `hasMore` |
| `s9` | Role & Filter Empty States (Standard Employee) | `A4`, `A5`, `A10`, `US-C3` | `no-relationship` empty state (`Inbox`, zero diagnostics) + `FilteredEmptyResults` with Clear filters |
| `s10` | System Read Failure & Offset Ceiling Refusal | `A6`, `A9`, `US-A2`, `US-B3` | HTTP 500 DataTable error state (never empty success) and HTTP 400 `offset > 100,000` refusal |
