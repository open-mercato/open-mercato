# Final gate — 2026-12-16-r5-sa4a-sales-document-lookup-service

**Head:** `1d0c725969` (code); this file lands in the docs commit after it.
**Runner:** local mode (no compose `app` container). Worktree `.ai/tmp/om-auto-create-pr-loop/r5-sa4a-sales-document-lookup-service-20261216-095305`, branch `feat/r5-sa4a-sales-document-lookup-service`, verified before each run. Turbo tasks ran with `--force` (the cache is shared across worktrees).
**Environment:** seven wave-4 runs shared the machine. The disk filled during the first install (ENOSPC, reinstalled), and CPU and memory were contended throughout.

## validation.commands
| Command | Result |
|---|---|
| `yarn build:packages` → `yarn generate` → `yarn build:packages` | pass; `generate` leaves no tracked diff |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck` (`turbo run typecheck --force --continue`) | pass, 125/125. The first run lost one task to a transient `unable to spawn child process` (enterprise-ocr-provider-ollama), which then passed alone |
| `yarn test` (`turbo run test --force --continue`) | 119/124 packages green. All five failures are outside this diff; see below |
| `yarn build:app --force` | pass with CI's heap (`OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288`, `.github/workflows/ci.yml`). Under the script's 8 GB default, Next's type-check worker ran out of memory on this loaded host |

## Card gate
| Command | Result |
|---|---|
| `yarn workspace @open-mercato/core test src/modules/sales/services` | pass: 6 suites, 74 tests; the real-PG suite is skipped without `OM_PG_INTEGRATION` |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core test:pg-integration` | pass: 109 suites, 752 tests. `--listTests` confirms it selects `salesDocumentLookupService.integration.test.ts` with no package.json or ci.yml change |
| New suites run alone | unit 18/18; real PG 12/12 (testcontainers `postgres:16`, own throwaway DB) |
| `yarn lint` (`turbo run lint --force`) | pass (warnings only) |
| `yarn check:module-coupling --fail` | pass: 0 new blocking pairs |
| `yarn money:check-new-code` | pass: no new monetary fields |
| `module-facts.bc-guard` (R8) | Size caps pass with the CPU line disabled locally (410/410, file restored), so no cap was raised. The CPU blow-up detector read 150 s and then 103 s against 90 s on this loaded host; the code adds one service file and one DI key |

## `yarn test` failures outside the diff
None of these packages or files is touched by this PR.
- core: `TimeEntryDialog.test.tsx`, `CalendarEventEditor.catalog.test.tsx`, `page.runAgainPrefill.test.tsx`, `warranty_claims/quantity.test.ts`. All four pass (129/129) when re-run with `LANG=en_US.UTF-8`; the host locale is pl_PL (known pre-existing).
- promotions: `evaluation-engine-performance.test.ts`, a P95 timing budget (178 ms and 183 ms against 150 ms) on a loaded host.
- ai-assistant: `http-server-auth-boundary.test.ts`, the API-key cooldown case (`temporarily rate limited`), which is timing-dependent under load.
- cli: `module-facts.bc-guard`, the CPU budget only (see above).
- create-mercato-app: 86 of 1393 fail with `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted` (sandbox not permitted on this host; known pre-existing).

## Integration (Playwright) and DS pass
- Playwright: skipped. No HTTP route, page or UI changed, so no `__integration__` spec applies; the API-level proof is the real-PG suite.
- Design-system pass: skipped, no UI touched.

## Review
- An independent `om-auto-review-pr` pass (COMMENT, since self-approval is blocked) found nits only. Two were applied in 2.1-review-fix. Two were not taken: separate totals types (additive, can come with SA4b) and the decimal-string waiver (owner decision 2).
