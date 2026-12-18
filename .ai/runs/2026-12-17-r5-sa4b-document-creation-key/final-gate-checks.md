# Final gate — r5-sa4b-document-creation-key

**Runner:** local mode (no compose `app` container), worktree `.ai/tmp/om-auto-create-pr-loop/r5-sa4b-document-creation-key-20261217-125841`, branch `feat/r5-sa4b-document-creation-key`, head `b100fabbcb`. Turbo gate tasks ran with `--force`, sequentially; exit codes captured unpiped.

| Command | Result |
|---------|--------|
| `yarn build:packages --force` | ✅ |
| `yarn generate --force` | ✅ no generated diff |
| `yarn build:packages --force` | ✅ |
| `yarn i18n:check-sync` | ✅ |
| `yarn i18n:check-values --baseline` | ✅ |
| `yarn i18n:check-usage` | ✅ (advisory unused-key noise, pre-existing) |
| `yarn check:module-coupling --fail` | ✅ 0 new blocking pairs |
| `yarn money:check-new-code` | ✅ no new money fields |
| `yarn typecheck --force` | ✅ |
| `yarn lint --force` | ✅ |
| `yarn workspace @open-mercato/core test src/modules/sales` | ✅ 251 suites, 2951 passed |
| `yarn workspace @open-mercato/core test:pg-integration` (testcontainers `postgres:16`) | ✅ 115 suites, 817 passed (16 env-gated suites skipped) |
| `yarn test --continue` | ⚠️ 124/128 tasks; failures are pre-existing: `cli` module-facts.bc-guard (CPU cap), `core` TimeEntryDialog + warranty_claims/quantity (Polish locale "2,5"), `promotions` evaluation P95 timing under load, `create-mercato-app` live-harness sandbox tests. `core` `PriceEditorOmnibusRow` failed once under load (load avg 29) and passed 13/13 on rerun. |
| `yarn build:app` | ⚠️ OOM at default heap under load; ✅ retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |
| `yarn db:generate` | ✅ only the `sales_document_creation_keys` migration kept; unrelated forms / query_index / wms drift deleted |
| `node scripts/generate-rls-table-inventory.mjs` | ✅ one new inventory line |
| Playwright `yarn mercato test:integration TC-SALES-R5-SA4b` (fresh ephemeral env) | ✅ 5/5 (first attempt: the ephemeral app build failed at default heap; rerun with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) |

Full Playwright suite: not run locally (shared machine, other wave-5 runners in their gates). CI's ephemeral-integration job is its first full run.
Design-system pass: not applicable (no UI file touched).
