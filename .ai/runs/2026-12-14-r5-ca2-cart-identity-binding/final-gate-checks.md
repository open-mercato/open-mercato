# Final gate — r5-ca2-cart-identity-binding

**Recorded:** 2026-12-14T17:29:16Z
**Head:** `cc1713f6b8` (Steps 1.1–2.3 and 4.1-review-fix; Step 3.1 waits for the owner)
**Runner:** local mode (no compose `app` container running)

## Step gate (CA2 prompt) and `validation.commands`

| Command | Result |
|---|---|
| `yarn build:packages` | pass (also rebuilt by the ephemeral runner on this head) |
| `yarn generate` | pass (no tracked generated change) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key count only) |
| `yarn typecheck` | pass — 114 of 114 tasks |
| `yarn workspace @open-mercato/cart test` | pass — 646 tests (7 real-PG suites skipped without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/cart test:pg-integration` | pass — 8 suites, 41 tests (new `mergeIdentityBinding.realCommands.integration.test.ts`; CA0, CA0b, CA1 suites unchanged) |
| `yarn workspace @open-mercato/core test` | 3487 suites / 38,598 tests pass; 3 tests in 2 suites fail only under this machine's `pl_PL` locale (decimal comma: `staff/.../TimeEntryDialog.test.tsx`, `warranty_claims/__tests__/quantity.test.ts`). Both pass with `LANG=en_US.UTF-8` (84/84); neither module is touched here. The step-gate suites (`moved-ecommerce-modules-compat`, `customer_accounts`) pass |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs, 0 stale baseline pairs |
| `node scripts/check-upgrade-notes-fragments.mjs` | pass |
| `yarn test` (whole monorepo) | not run locally: the machine is shared with 2–3 other runners (load average ~14 on 12 cores) and the run brief limits the full monorepo suite; cart and core, the only packages with source changes, ran in full above. CI runs it when the PR leaves draft |
| `yarn build:app` | covered by the ephemeral runner's production app build on this head (`Building application completed`) |

## Integration suite (`om-integration-tests`, managed ephemeral mode)

`yarn mercato test:integration --filter 'TC-CART-(BIND|STORE-01|R1-12|R13-01|ERR-01|CONC-01-05)'`:

**19 passed** (13.4 min of Playwright on a fresh ephemeral app built from head `cc1713f6b8`): TC-CART-BIND-01, 02, 03, 05 and 06 (new), and TC-CART-STORE-01, R1-12, R13-01, ERR-01 (5) and CONC-01-05 (6), unchanged.

First run (before 4.1-review-fix, head `c151bc3111` + the uncommitted suite): TC-CART-STORE-01, R1-12, R13-01, ERR-01 (5) and CONC-01-05 (6) passed unchanged; TC-CART-BIND-01 and 02 passed; BIND-03 failed because a group-less buyer's digest equals an anonymous one, so trigger 2 never fires (pre-existing, recorded in spec rev 10.11). The suite now uses a grouped buyer.

## Design-system pass

Not applicable: no UI files changed.

## Not covered locally

- Full monorepo `yarn test` (see above).
- GitHub CI skips most jobs while the PR is a draft (including `ephemeral-integration`); they run when it leaves draft, after the core-team waiver (RL-17).

## Resume 2026-12-15 — Step 3.1 (docs-only delta)

**Head:** `8cd093dda5` (on top of `244203b5b3`; no code change since the gate above on `cc1713f6b8`)
**Runner:** `om-auto-continue-pr-loop`, run `om-acprl-eb1c93a2`

The delta is the security-exception record (`waiver_by: adeptofvoltron` and the acknowledgement link), one sentence of the spec rev 10.11 changelog, and the run-folder files. Docs-only gate:

| Check | Result |
|---|---|
| `node scripts/check-upgrade-notes-fragments.mjs` | pass |
| `git diff --check` | pass |
| Manual re-read of the delta | done: `waiver_by` names a login in `.github/core-team.json`; the record links the member's own acknowledgement ([comment](https://github.com/open-mercato/open-mercato/pull/12567#issuecomment-7728440962)) |
| BACKWARD_COMPATIBILITY.md Emergency Security Exception, conditions 1–5 | hold: argued surface, removal limited to the binding check, fragment with storefront and operator steps, spec §16a, record with named signer, `security` label and the member's own comment |

Skipped, docs-only: `validation.commands`, the integration suite and the design-system pass. The code they cover is unchanged since `cc1713f6b8`, gated above. The full CI suite runs for the first time when the PR leaves draft.
