# Checkpoint 2 Verification — Phases 3 & 4 (Calendar Sync Hub Foundation + Inbound Engine)

- **Date:** 2026-12-15
- **PR:** #12649 (`feat/calendar-sync-hub-google-calendar`)
- **Runner:** Local mode (no worktree-local compose `app` container; Docker Postgres/Redis/Meilisearch running on localhost)
- **Progress:** 12 / 20 steps complete (Phases 1–4 done)

## Checks Run
| Check | Scope | Result |
|---|---|---|
| `jest --config jest.config.cjs` | `packages/calendar-sync` (6 suites, 49 tests) | PASS (49/49) |
| `node build.mjs` | `@open-mercato/calendar-sync` (62 entry points) | PASS |
| `yarn i18n:check-sync` + `yarn i18n:check-values --baseline` | All 98 modules (`en/pl/es/de/ko`) | PASS (0 missing, baseline matched) |
| `yarn template:sync` | Template & dependency parity | PASS |

## Deliverables Verified
- Standalone MIT OSS package `packages/calendar-sync` (`@open-mercato/calendar-sync`) with `calendar-provider.v1` contract, conformance suite, fake adapter, 7 entities + migration, lifecycle reconcile & setup discovery, connections/setups/settings commands/APIs/UI pages, 5-locale i18n.
- Inbound placement engine (`applyNormalizedEvent`), shared-meeting identity & two-phase primary swap/handover, UID collision guard, watermark/pending-write recovery, last-writer-wins conflict resolution, cancel/restore status state machine, privacy demotion & user-delete/undo handlers.
- Workers (`inbound`, `inbound-work`, `demote`, `poll-tick`, `horizon-roll`, `status-cleanup`), server-side redacted `GET /api/calendar_sync/events` & `/api/calendar_sync/events/[id]`, `calendar:customers.item-sources` headless widget, and `section:customers.calendar-peek.external-details` component override.
