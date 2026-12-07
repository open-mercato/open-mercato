# Notify — 2026-12-07-move-ecomm-cluster-packages

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-07T12:36:24Z — run started
- Brief: move cart, promotions, ecommerce, customer_groups, availability and assisted_selling out of core into six workspace packages, one PR, move-only.
- External skill URLs: none
- Decision: trial run on the fork `adeptofvoltron/open-mercato`; branch pushed to the `fork` remote; no upstream PR, comments or labels.
- Decision: temporary `@open-mercato/core` dependency for the new packages (pkarw), move first and decouple later, `assisted_selling` moves.

## 2026-12-07T12:54:27Z — step 1.3 scope decisions
- Decision: `packages/cli/src/lib/generators/openapi.ts` resolved `#generated/*` only against core's generated dir, so `yarn generate` failed on the moved promotions/ecommerce route files. The esbuild resolver now tries the importer's package `generated/` first, then core's. Without it, step 3.1 activation cannot generate.
- Decision: step 1.1's six `jest.config.cjs` files were syntactically broken (shell `$'` substitution). They are rewritten from core's jest config, reusing core's `jest.mocks` and `jest.setup.ts`.
- Decision: `ecommerce` TC-ECOM-020 imports the cart integration helper, but no dependency is declared because cart depends on ecommerce. Integration specs resolve through the hoisted workspace.

## 2026-12-07T13:49:12Z — checkpoint 1 (Steps 1.1–2.2)
- Typecheck green in core, cli and the six packages; their tests green; core has 4 expected failures owned by Step 3.3 and 5 unrelated environment failures.
- Delegations: Steps 1.3, 2.1, 2.2 ran in executor subagents (capable/standard tiers).
- Decision: the Commit column is filled with real SHAs at checkpoints; the earlier helper recorded pre-amend SHAs, corrected here.

## 2026-12-07T14:45:31Z — checkpoint 2 (Steps 3.1–3.3)
- Phase 3 closed: app and template activate the new packages; Docker, compose, CI and guards wired; cross-package tests repointed (core path tables resolve module dirs across packages).
- Typecheck 10/10; tests green except 5 core suites unrelated to the move (3 confirmed failing on the primary main checkout).
- Delegations: Steps 3.2 and 3.3 ran in executor subagents.

## 2026-12-07T15:47:54Z — final gate
- validation.commands: build, generate, i18n, typecheck and build:app pass. `yarn test` 74/75: one enterprise suite fails only under the pl_PL machine locale and passes with en_US.
- Integration (7 modules): 312 passed, 1 failed. TC-CHKT-PRECISION-002 also fails on a clean origin/main worktree (same 8 px overflow), so it is not a regression.
- DS pass skipped: move-only, no new UI source.
