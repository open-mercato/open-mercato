# Execution Plan: Supersede PR #12587 — Diagnose Upload Probe Limit Mismatches (#8504)

- **Branch:** `fix/issue-8504-upload-probe-mismatch`
- **Base:** `main`
- **Supersedes:** #12587 (authored by `open-mercato-maintenance[bot]`, commit `4bd4b53e0a64e1a2e588a2d6768c447703af8c21`)
- **Subject issue:** #8504
- **Engine:** `om-auto-create-pr (steps: 7, --loop: no)`

## Goal

Supersede PR #12587 on top of current `main` with zero merge conflicts and green CI, preserve and strengthen its runner/server attachment-limit mismatch diagnostic for `TC-WC-037`, verify the live integration spec against an ephemeral app, and document verification with `om-auto-qa-pr`.

## Scope

- `packages/core/src/modules/warranty_claims/__integration__/uploadStreamProbe.ts` — extracted chunked upload probe with actionable mismatch diagnostics when `finish: false` times out after exceeding `maxBytes`.
- `packages/core/src/modules/warranty_claims/__integration__/TC-WC-037-portal-upload-stream-limit.spec.ts` — uses `sendChunkedUpload`, passes runner ceiling, preserves 413/status/body/stream-bound assertions and fixture cleanup, and keeps `OVERSIZED_BODY_BYTES` strictly above `maxBytes` when env limits are raised.
- `packages/core/src/modules/warranty_claims/__tests__/upload-stream-probe.test.ts` — real-socket Jest regressions covering POST/PUT matching ceilings, higher server ceilings (including env key guidance), and non-mismatch timeout guard.

## Non-goals

- Do not alter production upload limits, authorization, portal attachment routes, or public contracts.
- Do not modify or close PR #12587's remote branch or locks; leave #12587 untouched for maintainer disposition.

## Risks

- Ephemeral test environment boot requires built workspace packages (`build:packages` → `generate` → `build:packages`) and Docker/Testcontainers availability.
- If `TC-WC-037` or portal UI QA uncovers an environment issue, record it honestly and fix any in-scope test-probe issue before finalizing.

## Progress
PR: #12652

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Supersede PR #12587 and tighten probe coverage

- [x] 1.1 Apply PR #12587 upload stream probe and tests onto latest main — a5483cff7e
- [x] 1.2 Tighten probe edge cases and unit test assertions — e447a312a4

### Phase 2: Validation and live integration verification

- [x] 2.1 Install dependencies, build workspace, and run targeted CI checks — a4e8e0655a
- [x] 2.2 Boot ephemeral app via om-prepare-test-env and run TC-WC-037 live — a4e8e0655a

### Phase 3: Review, QA evidence, and PR finalization

- [x] 3.1 Refresh PR body, apply normalized labels, and run om-auto-review-pr — 9b7b368c3e
- [x] 3.2 Run om-auto-qa-pr and publish QA verification evidence on the PR — 9b7b368c3e
- [x] 3.3 Post run summary, mark PR ready, and clean up ephemeral environment — 9b7b368c3e
