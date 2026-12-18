# Checkpoint 1 — Steps 1.1–1.5

**Date:** 2026-12-17
**Runner:** local mode (no compose `app` container), Node 24.16.0
**Worktree:** .ai/tmp/om-auto-create-pr-loop/r5-av2a-reserve-release-20261217-134927 on feat/r5-av2a-reserve-release

| Check | Result |
|---|---|
| `jest src/modules/wms/lib/__tests__/inventoryPolicy src/modules/wms/lib/__tests__/wmsReservationService` (core) | pass (29 passed; the PG suite skips without `OM_PG_INTEGRATION=1`) |
| `jest src/modules/wms/commands` (core, after the low-stock move) | pass (32 suites, 362 tests) |
| `jest src/lib/availability` (shared) | pass (28 tests) |
| `tsc --noEmit` (core) | pass |
| UI checks | skipped: no UI, no route in this run |

Code diff so far (packages): see `git diff --stat origin/main -- packages`.
