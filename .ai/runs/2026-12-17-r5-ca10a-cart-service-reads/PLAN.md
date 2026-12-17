# Execution plan — r5-ca10a-cart-service-reads

- **Date:** 2026-12-17
- **Branch:** `feat/r5-ca10a-cart-service-reads`
- **Mode:** Spec-implementation run (`om-auto-create-pr-loop`)
- **Source spec:** `.ai/specs/2026-08-14-cart-module.md` (§3.1a "(rev 10.1) Reads exposed to `assisted_selling`", §8.3, §8.4, §16a DI row, §18); consumer contract `.ai/specs/2026-09-22-assisted-selling.md` (§6.0 rev 6.3 B1/I10, §5.1, §6.1, §6.2, §6.3 step 2, §6.4, §7.1–§7.2, §11)
- **Plan step:** CA10a of the eComm Release 5 re-landing plan (`.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md`, not in the repository); wave-5 prompt pack, card CA10a. Tracking issue #12949.
- **Reference:** closed PR #8268 at `bdb747c36a` (fork Steps 4.4 `008238bd42`, 4.5 `33aa208ad5`, 5.3 `99acf639ee`; fixes `007cd899e7`, `2efd2b45b8`)
- **Prerequisites on `main`:** none hard. Soft: CA3 #12950 is merged (`62f130b362`), so this slice extends its `CartService` type, its imports and its `lib/__tests__/cartService.test.ts`.
- **Claim run id:** recorded in NOTIFY.md

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Cart spec: rev 10.14 changelog entry and the optional-members wording | inline | done | ffa088be20 |
| 1 | 1.2 | Basket reads getForOrganizations and resolveBasketByToken with unit tests | inline | done | 65fcf47489 |
| 1 | 1.3 | Proposal reads getProposalCartLines and getProposalCartPricedLines with unit tests | inline | done | f63facac87 |
| 1 | 1.4 | Typecheck guard: the four reads stay optional members | inline | done | 56c46fb6ec |
| 1 | 1.5 | Real-PostgreSQL suite for the four reads | inline | done | 8e27847598 |
| 1 | 1.6 | Upgrade note fragment cart-service-reads | inline | done | 87ba646dd5 |
| 1 | 1.7-review-fix | Review fixes: malformed ids, §8.3 wording, staff-principal note, cross-tenant proposal cases | inline | done | 7c81e929d9 |

## Goal

Give `assisted_selling` four plain, tenant- and organization-scoped reads on the existing `cartService` DI key — a basket by a list of organizations, a basket identity by cart token, a proposal cart's lines, a proposal cart's stored pricing — so it never imports cart entities. Nothing in `cart` calls them; AS2a, AS2b, AS3 and AS5 are the first callers.

## Scope (all in `packages/cart/src/modules/cart` unless stated)

- `lib/cartService.ts`: the eight input/result types, four **optional** `CartService` members with a one-line contract comment each, four `CartServiceImpl` methods (forked `em`, `findOneWithDecryption` / `findWithDecryption`, no write, no command).
- `lib/cartService.typecheck.ts`: a per-key `OptionalKeys<CartService>` guard listing the four names.
- `lib/__tests__/cartService.test.ts`: port the reference describes `resolveBasketByToken` (6) and `getProposalCartPricedLines` (2), add `getForOrganizations` and `getProposalCartLines` cases, and one no-command case per method. Reuse CA3's encryption/find mock (it already exists; only a named `mockFindWithDecryption` handle is added) and add the reference `makeContainer` / `basketScope` helpers by name.
- `lib/__tests__/cartService.reads.integration.test.ts`: real PostgreSQL (testcontainers), selected by `test:pg-integration`.
- `upgrade-notes/unreleased/2026-12-17-cart-service-reads.md`.
- `.ai/specs/2026-08-14-cart-module.md`: header "Revised", §3.1a sentence, §16a DI row, §18 entry.

## Non-goals

- `getAttributionLines`, `CartServiceAttribution*`, `toDecimalString`, `CartMergeLog` → CA10b.
- Anything CA3 owns (lock, `getSalesSnapshot`, `getCheckoutView`, `resolveCheckoutCartByToken`) — unchanged.
- Any file under `packages/assisted-selling`.
- Rewiring cart's own `/current/*` resolution (`lib/currentCartRoute.ts`, `peekCartCustomerUserId`) onto `resolveBasketByToken`.
- Converting the priced-line decimal strings to `Money` (existing `CartLineSnapshot` fields; S22 byte-identity).
- DI registration, compat re-export, migration, i18n: already correct on `main` (proven below).

## Already on `main` (proven, not re-added)

- `di.ts`: `cartService: asScopedService((scope) => new CartServiceImpl(scope))` — `auth` resolves per request scope.
- `packages/core/src/compat/modules/cart/lib/cartService.ts` is `export * from '@open-mercato/cart/modules/cart/lib/cartService'` — new types also appear on the deprecated core path.
- `Cart` has `@Unique({ properties: ['tokenHash'] })`; `CartKind = 'basket' | 'proposal'` and `CartStatus` exist; `hashCartToken`, `toCartSummary`, `toCartLineSnapshot` exist. No new column, no migration.

## Differences from the card / reference (recorded)

- **Optional members (R4, spec wins).** Assisted selling §6.0 rev 6.3 (audit finding **B1**) and `BACKWARD_COMPATIBILITY.md` §9: the four methods are optional on the `CartService` type; `CartServiceImpl` implements all four. The card and reference make them required.
- **Kind check on `getProposalCartLines`.** Cart §3.1a says each read is "restricted by `kind`". The reference read `CartLine` by cart id only, so a basket id returned the basket's lines. This slice reads the `Cart` with `kind: 'proposal'` first and returns `[]` when there is none.
- **Types.** `CartStatus` from `data/entities.ts` instead of `Cart['status']`.
- **Upgrade fragment** instead of `UPGRADE_NOTES.md` (R9); wording "gains", not "now requires".
- **Real-PG suite** added (pr-workflow `skip-qa` exemption: tenant scope touched).
- **Paths/gate:** `packages/cart` and `@open-mercato/cart`, not core.

## Audit findings that concern this step

- **B1** (spec-level audit `.ai/analysis/pre-implement-2026-09-22-assisted-selling-release-5.md`): the reference adds the reads as required members of a DI-replaceable interface; §9 allows optional methods only → optional members + typecheck guard.
- **I10**: the staff open (`POST /threads`) and authoring step 2 read the basket through `cartService.getForOrganizations` (not the HTTP admin read); a proposal-kind id answers `null` (→ `404` in the consumer).
- No step audit `.ai/analysis/pre-implement-r5-ca10a.md` exists in the primary checkout.

## Must keep

- `resolveBasketByToken` filters token hash, `kind: 'basket'`, tenant, organization, `storeId: input.storeId ?? null`; returns `null` without a query when tenant/organization is empty or the container `auth` names another tenant/org (`007cd899e7`, `2efd2b45b8`); decrypts with the input scope; never dispatches a command (`33aa208ad5`).
- `getProposalCartPricedLines` reads stored columns via `toCartLineSnapshot`, never re-prices; `null` when the proposal cart is gone or not `kind: 'proposal'` (`99acf639ee`).
- `getForOrganizations`: `null` list = unrestricted within the tenant; `[]` = `null` without a query; `kind: 'basket'` only (`008238bd42`).
- Existing lock/unlock/markConverted and CA1/CA3 typecheck guards unchanged.

## Implementation Plan

### Phase 1

- **1.1 Cart spec: rev 10.14 changelog entry and the optional-members wording** — header "Revised" prepend, §3.1a sentence replacement, §16a DI row "(new optional methods on an existing key)", §18 entry modelled on rev 10.10–10.13. Rev number re-checked at the final rebase.
- **1.2 Basket reads getForOrganizations and resolveBasketByToken with unit tests** — types (`CartServiceGetForOrganizationsInput`, `CartServiceResolveBasketByTokenInput`, `CartServiceResolvedBasketIdentity`), optional members, impl; unit tests (port 6 resolveBasketByToken cases; new getForOrganizations cases; no-command cases).
- **1.3 Proposal reads getProposalCartLines and getProposalCartPricedLines with unit tests** — types (`CartServiceGetProposalCartLinesInput`, `CartServiceProposalCartLine`, `CartServiceGetProposalCartPricedLinesInput`, `CartServiceProposalCartPricedLine`, `CartServiceProposalCartPricedDetail`), optional members, impl with the proposal-kind check; unit tests (port 2 priced-line cases; new getProposalCartLines cases; no-command cases).
- **1.4 Typecheck guard: the four reads stay optional members** — `OptionalKeys<CartService>` + typed const array of the four names in `lib/cartService.typecheck.ts`.
- **1.5 Real-PostgreSQL suite for the four reads** — `lib/__tests__/cartService.reads.integration.test.ts` modelled on `__tests__/privacy.erase.integration.test.ts`.
- **1.6 Upgrade note fragment cart-service-reads** — `upgrade-notes/unreleased/2026-12-17-cart-service-reads.md`.
- **1.7-review-fix Review fixes: malformed ids, §8.3 wording, staff-principal note, cross-tenant proposal cases** — from the independent review pass: non-UUID ids answer `null`/`[]` without a query (no 22P02 → 500); §8.3 reworded in place; JSDoc + note that a contradicting staff session yields `null`; cross-tenant and malformed-id cases in the real-PG suite; upgrade note wording for the not-yet-shipped consumer.

## Gate

- `yarn workspace @open-mercato/cart test`, `yarn workspace @open-mercato/cart typecheck`, `yarn workspace @open-mercato/cart test:pg-integration` (Docker).
- `yarn check:module-coupling --fail`, `yarn money:check-new-code`, `yarn lint` (changed files), `git status` without generated drift.
- Full `validation.commands` from `.ai/agentic.config.json` (local mode, turbo `--force`).

## Risks

- CA4a (parallel, later) also adds a cart-spec §18 entry; rev number taken at final rebase.
- Size estimate ~230 code / ~550 tests; split line ~480 code / ~1,100 test lines (R2).

## External References

- None (`--skill-url` not passed).
