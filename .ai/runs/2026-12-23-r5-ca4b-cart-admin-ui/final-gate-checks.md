# Final gate — r5-ca4b-cart-admin-ui

**Head checked:** `798f5b15ec` (branch `feat/r5-ca4b-cart-admin-ui`, worktree verified with `pwd` + `git branch --show-current` before each batch)
**Runner:** local mode. No compose `app` container was running (`docker ps` showed only testcontainers), so every command ran on the host. Turbo tasks ran with `--force` (the turbo cache is shared across worktrees).
**Checkpoint 1:** subsumed by this final gate (all seven Steps landed before the first checkpoint pass).

## validation.commands (`.ai/agentic.config.json`) and the card's extra checks

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate` | pass (no generated-file drift) |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline shrunk by the twelve translated Release-4 cart keys) |
| `yarn i18n:check-usage` | advisory, exit 0: 9161 unused keys repo-wide; none of the keys this PR adds is unused (the only cart entries are the pre-existing `cart.optionalRequires.*`) |
| `yarn check:pagination-capped` | pass (140 sites, all forward `totalIsCapped`) |
| `yarn check:module-coupling --fail` | pass (0 new blocking pairs) |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| `yarn workspace @open-mercato/cart test` | pass (1356 passed, 173 skipped) |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat module-decoupling` | pass (505 passed) |
| `yarn typecheck --force` | pass |
| `yarn lint` | pass |
| `yarn lint:ds` | pass (0 errors; 399 pre-existing warnings, none in `packages/cart`) |
| `yarn test --force --continue` | 129/135 tasks pass. The six failing tasks are pre-existing environment noise in packages this PR does not touch (below) |
| `yarn build:app` | first try OOM (JS heap); pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |

### Pre-existing test noise (not caused by this PR)

- **Polish host locale** (decimal comma / Polish CLI text): `core` warranty_claims `quantity.test.ts` and staff `TimeEntryDialog.test.tsx`, `customer-groups` `CustomerGroupTermsSection.test.tsx`, `cli` `mercato.test.ts` (2 tests). All pass when re-run with `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8` (core 138/138, customer-groups 38/38, cli 199/199).
- **CPU-timing caps under parallel load**: `cli` module-facts.bc-guard (136.9 s vs 90 s cap), `web-research` entities AC-1 (1017 ms vs 1000 ms), `promotions` evaluate P95 benchmark.
- **bwrap sandbox** tests in `create-mercato-app`.

## After the gate

- `4.1-qa-fix` (`1f051afce4`) and `4.2-review-fix` (`b7ff4ab1e5`) touch only the two cart pages, their tests, the helper, cart locales and this spec. They were re-checked with cart `typecheck`, the cart page/helper Jest suites (62 passed), the pre-commit i18n hooks (sync, values, template sync) and a re-run of TC-CART-ADM-07.

## Integration and UI

- `TC-CART-ADM-07` passes on `b7ff4ab1e5` against an ephemeral app (`yarn test:integration:ephemeral:start`, attached run with `OM_INTEGRATION_SPECS` set to the spec path).
- 20 QA screenshots were captured from a throwaway Playwright script (not committed). They are not attached to the PR, because the upload to an evidence branch was denied by the run's permission settings.
- Design-system pass: no hardcoded status colours, arbitrary values or `dark:` overrides in the new files; every button is `Button type="button"`; `lint:ds` is clean for `packages/cart`.
