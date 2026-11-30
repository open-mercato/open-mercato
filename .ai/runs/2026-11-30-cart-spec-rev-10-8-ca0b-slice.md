# Cart spec rev 10.8 — move promotion-write and reprice locking from CA0 to CA0b

Source doc: .ai/specs/2026-08-14-cart-module.md

## Goal

Record owner decision D-R5-CA21 (2026-11-30): the promotion-write and reprice locking that rev 10.7 added to re-landing slice CA0 ships as its own slice, CA0b. Spec only.

## Scope

- `.ai/specs/2026-08-14-cart-module.md`: header table, §8.1 slice attribution, §14 `TC-CART-CONC-12` attribution, §15 CA0 row, new CA0b row, Gates paragraph, §18 changelog entry for rev 10.8 with D-R5-CA21.

## Non-goals

- The locking rule itself and `TC-CART-CONC-12` stay exactly as rev 10.7 states them.
- The three open design questions for CA0b (code reservation on an in-lock refusal, `cart.get` waiting on the cart lock, the real-command promotions race harness) are not settled here; they go to the CA0b tracking issue.
- No code, no migration, no change to PR #10008.
- The rev 10.7 changelog entry is history and is not rewritten.

## Implementation Plan

### Phase 1: Spec revision

1. §15: restore the CA0 row to what #10008 delivers, add the CA0b row after it, and state in the Gates paragraph that Phase 4a includes CA0b.
2. §8.1 and §14: re-attribute the promotion-write and reprice rule and `TC-CART-CONC-12` from CA0 to CA0b, wording of the rule unchanged.
3. Header table and §18: rev 10.8 entry dated 2026-11-30 with decision D-R5-CA21.

## Risks

- A reader of the rev 10.7 changelog entry still sees "§15 CA0" for this work; the rev 10.8 entry directly above it says where it moved.
- Phase 4a could be read as complete without the promotion lock; the Gates paragraph and the CA0b row (must pass before CA3) prevent that.

## Progress

PR: #11263

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Spec revision

- [x] 1.1 §15 CA0 row, CA0b row and Gates paragraph — a907f73774
- [x] 1.2 §8.1 and §14 slice attribution — a907f73774
- [x] 1.3 Header table and §18 rev 10.8 changelog with D-R5-CA21 — a907f73774
