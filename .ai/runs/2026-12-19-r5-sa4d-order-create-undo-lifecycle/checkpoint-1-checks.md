# Checkpoint 1 — Steps 1.1–3.1

**Runner:** local mode (no compose `app` container running). Worktree `fix/r5-sa4d-order-create-undo-lifecycle`.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/core test documents.create-undo-lifecycle.test documents.delete-undo-lifecycle` (after 2.1) | pass, 20/20 |
| `… test documents.create-undo-lifecycle.test documents.convert-to-order` (after 2.2 / 2.4) | pass, 25/25 |
| `… test documents.suppress-staff-notification documents.create-redo-omnibus documents.creation-key.test` (after 2.3) | pass, 213/213 (omnibus redo test now counts create side effects only) |
| `OM_PG_INTEGRATION=1 jest documents.create-undo-lifecycle.integration` (own testcontainers Postgres) | pass, 10/10 |
| `OM_PG_INTEGRATION=1 jest 'src/modules/sales/.+\.integration\.test\.ts$'` (all sales real-PG suites, incl. order-lifecycle-events, creation-key, status-fence, create-undo) | pass, 14 suites / 104 tests |

No UI touched; no browser pass (API-only change). Enterprise Contribution Guard: `git diff --name-status origin/main...HEAD` shows no `A` runtime file under `packages/core/src/modules/` outside `__tests__` / `__integration__`.
