# Work Inbox Bounded Pagination — Interactive Backend Prototype

This directory contains a static, pre-implementation backend prototype derived from [`.ai/prototypes/work-inbox-bounded-pagination/REQUIREMENTS.md`](REQUIREMENTS.md) and the design proposal in [`.ai/specs/2026-11-22-bounded-work-inbox-pagination.md`](../../specs/2026-11-22-bounded-work-inbox-pagination.md) (PR #10300, `Refs #8165`).

## Review

Open `index.html` directly, or serve this directory on localhost when browser automation requires HTTP:

```bash
cd .ai/prototypes/work-inbox-bounded-pagination
python3 -m http.server 8899 --bind 127.0.0.1
```

Keep the server attached to the current terminal session and stop it immediately after review.

The toolbar supports click-through, presentation, and comment modes plus light/dark theme switching. Comments are **not live collaboration**: they remain in this browser's `localStorage` (isolated under `work-inbox-bounded-pagination`) until a reviewer chooses **Export for repository**, replaces `comments.js`, and commits the result. The operation-log format preserves independent replies and deletion tombstones when reviewers merge exports.

## Authority & Limitations

- **The specification is the authority, not this prototype.** Where the two ever disagree, [`.ai/specs/2026-11-22-bounded-work-inbox-pagination.md`](../../specs/2026-11-22-bounded-work-inbox-pagination.md) and its [enterprise addendum](../../specs/enterprise/2026-11-22-agent-disposition-bounded-pagination.md) win.
- **Design review only:** Every Phase 0 decision (`Q1`–`Q4`) remains an unapproved proposal (`NEEDS HUMAN CONFIRMATION`). Nothing here is implemented or authorized for rollout.
- **Illustrative interactions:** Navigation (`data-goto`), theme toggle, presentation mode, and anchored review comments work locally. Backend mutations (`Claim Next`, `Claim Task`, `Release Task`, pagination fetches) and the muted telemetry callout bars on Screens 3, 5, 7, and 8 are illustrative only and are not rendered in production UI.
- **Deliberate prototype differences:** Icons use an embedded Lucide SVG sprite instead of `lucide-react` imports, and text is hardcoded instead of translated through `useT()`. Both patterns are forbidden in production code.
- **Synthetic data only:** All company names, order/PO numbers, user names, and workflow/proposal IDs are fictional.
- **Generated tokens:** `tokens.css` is generated from `apps/mercato/src/app/globals.css`. Refresh or verify it with `.ai/skills/om-mockup-prototype/scripts/sync-tokens.mjs` rather than editing it by hand.

## Screen Inventory

| # | ID | Screen | Spec / Story Coverage | What it helps reviewers decide |
|---|---|---|---|---|
| 1 | `s1` | Decision Matrix — Q1–Q4 & State Map | `Q1`–`Q4`, `A1`–`A10` | Read-first map of all four Phase 0 approval gates |
| 2 | `s2` | Work Inbox — Page 1 (Canonical Interleaved Queue) | `Q1`, `Q4`, `A1`, `A2`, `US-A1` | Interleaved `user_task` + `agent_disposition` ordering (`NULLS LAST`, `createdAt ASC`) |
| 3 | `s3` | Work Inbox — Deep Page (Page 2,001 / Offset 100,000) | `Q1`, `Q4`, `A1`, `A2`, `A7`, `US-A2` | Offset ceiling behavior, bounded hydration, coincident-ID tie-breaks |
| 4 | `s4` | Row Actions & Claim Confirmation Dialog | `A9`, `A10`, `US-A3`, `BC §6` | Frozen `workflows.tasks.list` extension spot (`Review proposal`), claim confirm & `Claim Next` CAS |
| 5 | `s5` | Partial Degradation — Unsupported Legacy / Failed Source | `Q2`, `A6`, `A8`, `A10`, `US-B1` | Legacy provider exclusion, error flash toast, recalculated surviving page |
| 6 | `s6` | All Sources Degraded — Empty State | `Q2`, `A6`, `A10`, `US-B2` | `degraded` empty state precedence and copy nuance for `bounded-pagination-unsupported` |
| 7 | `s7` | Page-Scoped Entity-Hidden Banner (Admin View) | `Q3`, `A4`, `A10`, `US-C1` | Info alert on partial-hidden page; copy review (`"in this queue"` vs `"on this page"`) |
| 8 | `s8` | All-Hidden Candidate Page with `hasMore: true` | `Q3`, `A3`, `A4`, `US-C2` | `entity-hidden` empty state without duplicate alert + enabled Next Page via consumed keys |
| 9 | `s9` | Role & Filter Empty States (Standard Employee) | `A4`, `A5`, `A10`, `US-C3` | Fail-closed SQL scoping (`diagnostics` absent), `no-relationship` vs `FilteredEmptyResults` |
| 10 | `s10` | System Read Failure & Offset Ceiling Refusal | `A6`, `A9`, `US-A2`, `US-B3` | Shared DB HTTP 500 error panel (never empty success) & HTTP 400 `offset > 100,000` refusal |
