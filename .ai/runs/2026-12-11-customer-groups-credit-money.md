# Execution plan — customer groups credit and approval amounts use Money and MoneyColumns

Source doc: .ai/specs/2026-08-14-customer-groups-and-b2b-terms.md
Engine: om-auto-create-pr (steps: 5, --loop: no)

## Goal

Record owner decision RL-13 (eComm Release 5 re-landing plan, 2026-12-11) in the customer groups spec: the new Release 5 money values (credit limit, ledger amounts, approval snapshot amounts, event payload amounts) use the platform `Money` value object and persist through `MoneyColumns`, as root `AGENTS.md` requires since #9978. Docs only; CG2a waits for this PR.

## Scope

- `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md`: §5.4, §5.5, §5.6 (columns), §6 and §6.3/§6.5 (service contract), §7.4/§7.5, §8.4, §9 and §9.2 (wire format and errors), §10.1 (payloads), §12, §13, §14 (CG2a–CG8 rows), §16, changelog.
- `.ai/specs/2026-08-14-cart-module.md` and `.ai/specs/2026-03-19-checkout-simple-checkout.md`: only the call lines whose shape changes (`requestApproval`, the approval qualification check, `reserveCredit`), each with a dated changelog line.

## Non-goals

- Any code, migration or snapshot.
- The shipped terms columns `default_credit_limit`, `approval_required_above`, `min_order_value` (`ExactDecimalType`, #7324 / CG1 #10005) and the `number` fields of `ResolvedTerms`: they stay as they are and are listed as existing and exempt.
- D-R5-CG5 (2-dp currencies only for credit accounts) stays an owner decision; only its wording moves to `resolveCurrency`.
- Cart and checkout's own response and event payload money fields (cart `approval` view, `cart.approval.requested`): the cart and checkout tracks own them.
- The re-landing plan files (untracked).

## Implementation Plan

### Phase 1: Customer groups spec

1. Data models: `MoneyColumns` embeds with their exact column names (`credit_limit_`, `amount_`, `balance_after_`, `amount_gross_`), account precision, the RL-13 Money rule replacing the C1 paragraph, the exempt list.
2. Service contract, wire format and errors: `Money` in-process (no separate `currencyCode` where a `Money` carries it), `MoneyInput` on requests and responses (`moneyInputSchema` + `resolveMoney`, `serializeMoney`), `MoneySnapshot` in events, boundary rounding as `rescaleMoney` half-up to the account precision.
3. BC, risks, coverage, phases, compliance, changelog: §8.4 DB row, new risk row, §13 tests, §14 CG2a–CG8 rows, §16 Money row, the 2026-12-11 changelog entry.

### Phase 2: Consumer specs

1. Cart §9a.1/§9a.3/§9a.4 and checkout §7.2 step 4/§8.3 call shapes, plus one dated changelog line in each.

### Phase 3: Gate

1. Docs gate: `yarn agents:check-budget`, markdown links of the touched sections, grep for leftover `ExactDecimalType` / 2-dp claims on new Release 5 columns, diff re-read.

## Risks

- Call-shape drift between the three specs: mitigated by changing all three in this PR with matching changelog lines.
- Removing the "2 assumed without `currencies`" fallback makes credit accounts require the `currencies` module; recorded as a consequence of RL-13 (Money has no ISO fallback).

## Progress

PR: #12306

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Customer groups spec

- [x] 1.1 Data models use MoneyColumns — 93a6856551
- [x] 1.2 Service contract, wire format and errors use Money — 9d77825fa0
- [x] 1.3 BC, risks, coverage, phases, compliance and changelog — 9276530f86

### Phase 2: Consumer specs

- [x] 2.1 Cart and checkout call shapes with changelog lines — 38d6ddf405

### Phase 3: Gate

- [x] 3.1 Docs validation gate — 38d6ddf405
