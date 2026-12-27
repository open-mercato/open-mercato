# Final gate — 2026-12-23-r5-ch3-cart-backed-links

**Timestamp:** 2026-12-27
**Head:** bfde08da7e (after the merge of origin/main 821545f2bb and the coupling fix)
**Runner:** local mode, Node 24 (no compose `app` container). Turbo tasks run with `--force`.

## Full gate (`.ai/agentic.config.json` → `validation.commands`), pre-merge head b544c3ad01

| Command | Result |
|---|---|
| `yarn build:packages` | pass (134/134) |
| `yarn generate` | pass |
| `yarn build:packages` | pass (134/134) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | exit 0 (advisory unused keys only; every key this PR adds is used) |
| `yarn typecheck` | pass (136/136) |
| `yarn test` | exit 1 — failures only in `@open-mercato/cli`, `core`, `customer-groups`, `create-mercato-app`, all pre-existing/environmental (Polish-locale formatting, module-facts.bc-guard CPU cap under load, bwrap harness sandbox). Each re-run in isolation with `LANG=en_US.UTF-8` passed. No checkout or cart failure. |
| `yarn build:app` | pass (needs `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) |

## After merging origin/main (50 commits, clean) and the coupling fix

| Check | Result |
|---|---|
| `yarn install` + `yarn build:packages` | pass |
| `yarn generate` | pass, no tracked change |
| `yarn workspace @open-mercato/checkout test` | pass — 1425 passed, 40 skipped |
| `yarn typecheck --force` | pass (137/137) |
| `yarn build:app` | pass (with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) |
| `yarn i18n:check-sync` | pass (checkout locale files re-sorted with `--fix`) |
| `yarn money:check-new-code` | pass |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs (after declaring `catalog`, `sales` in `optionalRequires` and guarding the pickers with `useModuleEnabled`) |
| core module-decoupling + R8 guards | pass 36/36 |
| cli module-facts | pass 550/550 (low load) |
| DS lint (`eslint.ds.config.mjs`) on `SimpleCheckoutFields.tsx`, `LinkTemplateForm.tsx`, `pay-links/page.tsx` | pass, 0 findings |

## Integration (ephemeral env, `yarn test:integration:ephemeral --filter TC-CHKT-06`)

| Spec | Result |
|---|---|
| TC-CHKT-060 link sessions | pass 9/9 |
| TC-CHKT-061 link form cart lines | pass (flaky once on the merged head, passed on retry; passed first time on the previous run) |

## UI verification

Screenshots of the admin link form (create page default, simple checkout with cart lines, saved link in the list) were taken in the ephemeral env and posted on the PR. The 390 px and `pl` locale shots were not captured: the throwaway capture script lost the "Cart lines" anchor after the save navigated back to the list. Responsive layout and the `pl` copy rely on the shared CrudForm grid and the 5-locale i18n check.
