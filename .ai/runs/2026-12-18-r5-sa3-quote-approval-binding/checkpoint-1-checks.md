# Checkpoint 1 — Steps 1.1 to 2.5

**Runner:** local mode (no compose `app` container), worktree branch `feat/r5-sa3-quote-approval-binding`, head `7bfa64e1a1`.

| Check | Result |
|-------|--------|
| core `tsc --noEmit -p tsconfig.json` | ✅ |
| `yarn i18n:check-sync` | ✅ |
| `node scripts/i18n-check-staged.mjs` | ✅ |
| `yarn workspace @open-mercato/core test src/modules/sales` | ✅ 263 suites, 3133 passed (13 suites env-gated skipped) |
| eslint on the touched sales lib, route, page, command and spec files | ✅ 0 errors |

New tests: `lib/__tests__/quoteApprovalRequirement.test.ts` 20, `commands/__tests__/documents.quote-approval-requirement.test.ts` 9, `api/__tests__/quotes.acceptance.test.ts` +20 (67 total), `frontend/quote/[token]/__tests__/page.test.tsx` +5 (10 total, the #8665 cases stay green).

Found and fixed at this checkpoint (Step 2.5): the accept route resolved the approval reader for every quote, so `api/quotes/accept/__tests__/rateLimit.test.ts` (a container that answers any name) failed with 400. The reader is now resolved only for a quote that carries a requirement.

UI verification (browser screenshots): skipped. No dev runtime is running in this worktree, and the shared machine has other wave-6 runners. The page change is covered by the unit tests and by Playwright case c in `TC-SALES-R5-SA3`, which runs in the final gate's ephemeral environment.
