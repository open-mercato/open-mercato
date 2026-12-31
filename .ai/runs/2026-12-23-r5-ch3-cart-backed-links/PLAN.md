# Execution Plan — r5-ch3-cart-backed-links

**Date:** 2026-12-23
**Slug:** r5-ch3-cart-backed-links
**Branch:** feat/r5-ch3-cart-backed-links
**Base:** `origin/main` at `3b633abe45` (CH1a #12586, CH1b #13102, CH2a #13341, CH2b #14020, F1 #10011, F3 #10010, CA2b #12746 merged)
**Source spec:** .ai/specs/2026-03-19-checkout-simple-checkout.md (v2.4.20) — §3.2, §3.3, §3.4, §4.1, §4.3, §5.3, §9.0, §9.2, §9.3, §10, §11, §13, §14a, §16, §17 CH3, §21; cart spec .ai/specs/2026-08-14-cart-module.md §6a.4, §4.2, CA2b record (rev 10.12)
**Re-landing plan:** step CH3 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; R1–R14; §7.3 RL-22, RL-35, RL-52, RL-61, RL-62, RL-69, RL-70, RL-76…RL-79); wave-9 pack part `.ai/plans/wave9-parts/CH3.md` (primary checkout)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: original Step 3.5 `5bcf30e047`, fixes `c8b9531a76` (Finding 9), `ccb8bc0f15`, `f0fadba93d`, `6357f3931b` (review C1)
**Tracking issue:** #14189 (wave 9)
**Claim run id:** c6a548e4-0ed6-4e0d-bdd1-16a6f6f2b047

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec text: checkout §3.2, §4.3, §5.3, §9.0, §9.2, §14a, §16, §17 docs prerequisites | dispatch | done | f3c63d093a |
| 1 | 1.2 | Schema: CheckoutLinkCartTemplate, six link-settings columns, migration, privacy and data-exit | group:A | done | 40f54899ab |
| 1 | 1.3 | Validators: link settings, cart template lines, discriminated session-create union | group:A | done | c8a4743b96 |
| 1 | 1.4 | Link settings write path through link and template commands | group:A | done | 92d01d928b |
| 1 | 1.4-review-fix | Keep create schemas Zod objects; flat-rate currency check on template update | inline | done | 0fcc9962ed |
| 1 | 1.5 | checkout.cartTemplate.* undoable commands | group:B | done | 104327f7d6 |
| 2 | 2.1 | Link API carries cartTemplateLines (POST, PUT, GET) | group:B | done | 94e0af0cd4 |
| 2 | 2.2 | lib/payLinkCartSeed.ts and the readCustomerAuth export | group:C | done | 80cca0a595 |
| 2 | 2.3 | Session create link branch, POST /sessions link route, error codes | group:C | done | d5b177bbc6 |
| 2 | 2.4 | Delivery: link flat rate and tax rate for link sessions | dispatch | done | 5033dd37a9 |
| 2 | 2.5 | Guards, generate, upgrade note, Phase A 404 for simple_checkout, TC-CHKT-060 | dispatch | done | 0ccd4e8c3a |
| 3 | 3.1 | Admin link form: checkout type, cart lines group, sales channel, flat rate | group:D | done | 7e84a9554b |
| 3 | 3.2 | Playwright TC-CHKT-061 link cart lines form | group:D | done | 6a359dfc04 |
| 3 | 3.3 | Checkout spec §21 v2.4.21 and Status line | inline | done | 4d73ff92de |
| 3 | 3.3-review-fix | Integration specs: gross price fixture with tax rate; created link id read from the DB | inline | done | b403c4e770 |
| 3 | 3.2-review-fix | Declare catalog and sales as optional checkout peers and guard the form pickers (module coupling) | inline | done | a37a68811c |
| 3 | review-fix-1 | om-auto-review-pr: simple checkout currency checks (pricing currency skipped, flat rate vs lines), http(s) image URLs | inline | done | ac9b9c8a16 |

Prompt Step N maps to row N in table order (prompt Step 1 = 1.1 … Step 12 = 3.2, "Last Step" = 3.3).

## Goal

A merchant configures a `simple_checkout` link with template lines, a sales channel and an optional flat rate through the link API and the admin link form; `POST /api/checkout/sessions` with `{ source: 'link', slug }` seeds a `pay_link` cart from those lines through a trusted context and opens a session on it; a reload with the session token resumes it; a link session is offered the link's flat rate.

## Scope

Package `checkout` only (entities + one migration, validators, link/template commands, new `checkout.cartTemplate.*` commands, link API, `lib/payLinkCartSeed.ts`, session create link branch, sessions route, delivery quote link branch, Phase A pay routes 404 for `simple_checkout`, admin link form, i18n ×5, openapi, unit/route tests, Playwright TC-CHKT-060/061), the checkout spec, one upgrade-notes fragment, R8 guard rows only if they fail.

## Non-goals

`reserveCheckoutLinkSlot` / `releaseCheckoutLinkSlot` / `link_slot_attempt` writes (CH4); freeform template lines (D-CH3-2); a buyer route for `is_quantity_editable` quantities; copying cart template lines from link templates; checking `sales_channel_id` against sales; any change in cart, sales, ecommerce or promotions; no cart spec edit.

## Owner decisions (2026-12-23)

- **D-CH3-1 = B (RL-76):** one PR; Steps 1–12 incl. the admin form land here.
- **D-CH3-2 = A (RL-77):** a catalog product is required on every template line (validators + commands); `product_id` column stays nullable.
- **D-CH3-3 = A (RL-78):** a `simple_checkout` link is a cart entry point only; Phase A pay GET and submit answer their not-found 404 for it; `validatePricingConsistency` is skipped for it; the form hides the pricing group.
- **D-CH3-4 = A (RL-79):** 404 not_found / 403 link_password_required / 422 link_unavailable / 409 link_usage_limit_reached / 422 sales_channel_unresolved.

## Differences from the card / reference (R4, logged)

1. Write path: four undoable `checkout.cartTemplate.*` commands and `cartTemplateLines` carried inside the link resource (spec §4.3, §11, §17; audit S25) — the card had no write path.
2. Link settings from RL-52: `flat_rate_shipping_*` (MoneyColumns embed + label + tax rate) and `sales_channel_id` on `CheckoutLinkTemplate` (both tables), their write path, form fields and the link branch of the delivery fallback.
3. Buyer identity: checkout never calls `resolveForBuyer`; it passes only `customerUserId` (same-scope customer session) and the link's `salesChannelId` to `cart.create` (spec §4.3 step 3, cart §6a.4 rev 10.3) — the card's resolveForBuyer call is dropped.
4. `X-Checkout-Session-Token` header helpers already on main (CH1b) — not re-added to `commands/session.ts`. `checkout.cartTemplate.*` events already declared (CH1a).
5. Error codes: spec 409 `link_usage_limit_reached` and D-CH3-4's `link_password_required` (403), `link_unavailable` (422) replace the card's `checkout_link_unavailable` / `checkout_link_password_required` / `checkout_link_cart_template_empty`.
6. Money: `unit_price_override` is a `MoneyColumns` embed (prefix `unit_price_override_`), not the reference's `numeric(12,2)`; the seed passes `{ amount: Money, basis: 'gross' }`.
7. Migration is a fresh `Migration<timestamp>_checkout`, not `Migration20261027220000`.
8. Upgrade notes go to a fragment `upgrade-notes/unreleased/2026-12-23-checkout-cart-backed-links.md` (R9).
9. Encryption: no encryption map for the new table (no personal data), so no backfill (R14 does not apply).
10. `checkout.cartTemplate.delete` refuses a locked link but not a `pay_link` one (create, update and reorder refuse both): a link switched to `pay_link` can still have its stale lines removed through the same PUT; deleting never writes a line onto a link that cannot use it.
11. Cart-template validation status: a currency rule (one currency per link, override in the line's currency) answers 422 with a field error, in the commands and in the link API; any other line schema issue answers 400.
12. Link API line sync: unchanged lines in their current order issue no command; a list that moves every line to another currency deletes the live lines and creates the list as new lines (ids change), because a line can only take the currency the other live lines use.

## Risks

- Diff size: ~1,900 code. R2 stop: if the code diff passes ~2,200 lines before Step 3.1, stop and report.
- Shared files with CH4 (batch 2): `lib/payLinkCartSeed.ts`, `commands/session.ts`, `data/validators.ts`, `data/entities.ts`, migration snapshot, i18n, `lib/sessionRouteErrors.ts`, spec §21 (CH3 takes v2.4.21).
- Playwright suites need the new migration applied; the shared dev DB is never migrated (CI is their first run if not runnable locally).

## Implementation Plan

The binding detail for every Step is the CH3 implementation prompt of the wave-9 pack (`.ai/plans/wave9-parts/CH3.md`, section "## 3.", the ```text block; primary checkout, untracked). Its "Docs prerequisites" list items 1–10 are the spec text of Steps 1.1 and 3.3. Each Step = one commit.

### Phase 1 — schema, validators, write path
- **1.1 Spec text** — prompt Step 1: wave-9 pack CH3 "Docs prerequisites" items 1–9. §21 comes in 3.3. No cart spec edit.
- **1.2 Schema** — prompt Step 2.
- **1.3 Validators** — prompt Step 3.
- **1.4 Link settings write path** — prompt Step 4.
- **1.5 cartTemplate commands** — prompt Step 5.

### Phase 2 — link API, seeding, session, delivery, guards
- **2.1 Link API** — prompt Step 6.
- **2.2 payLinkCartSeed** — prompt Step 7.
- **2.3 Session link branch + route + codes** — prompt Step 8.
- **2.4 Delivery** — prompt Step 9.
- **2.5 Guards, docs, Phase A, TC-CHKT-060** — prompt Step 10.

### Phase 3 — admin form, Playwright, spec record
- **3.1 Admin form** — prompt Step 11.
- **3.2 Playwright TC-CHKT-061** — prompt Step 12.
- **3.3 Spec §21** — prompt "Last Step" + Docs prerequisites item 10.

Checkpoints: after 1.5 (checkpoint 1), after 2.5 (checkpoint 2); the final gate after 3.3.
