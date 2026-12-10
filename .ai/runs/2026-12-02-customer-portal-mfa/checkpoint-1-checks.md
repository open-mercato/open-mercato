# Checkpoint 1 — Steps 0.1–0.5

- **Recorded:** 2026-12-02T10:39:12Z
- **Steps:** 0.1–0.5 (4615560b12..a8bde21a3e)
- **Touched areas:** packages/core customer_accounts (gate contract, session issuance helper, login / magic-link verify / invitation accept routes, OpenAPI, i18n), portal (login, magic-link and invite pages, mfaRedirect helper)

| Check | Result |
|---|---|
| `npx jest src/modules/customer_accounts src/modules/portal` (packages/core) | pass — 133 suites, 1360 tests (5 skipped) |
| `tsc --noEmit -p packages/core/tsconfig.json` | pass |
| `yarn i18n:check-sync` (pre-commit hook on 0.3/0.4/0.5) | pass |
| UI verification | skipped — the portal pages only change behaviour when an enterprise gate intercepts, and no gate is registered until Step 3.4. UI runs at the Phase 3 checkpoint. |

## Executor decisions accepted
- 0.1: a gate whose construction throws is rethrown (fail closed) instead of being treated as absent. The route turns it into a 503 (Step 0.3).
- 0.3: `orgSlug` comes from the user's own organization via `findOrganizationInTenant` (server-trusted), and is looked up only when a gate is registered.
- 0.5: the pages navigate with `replaceWithPageReload`, the full-reload form of `router.replace`, because `boundaryNavigation.test.ts` forbids `router.*` on public auth pages.
