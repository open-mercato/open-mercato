# Preserve financial and inventory outcomes under retries and reversals

## Goal and scope

Address [#14395](https://github.com/open-mercato/open-mercato/issues/14395) against main.
Keep [#14380](https://github.com/open-mercato/open-mercato/pull/14380) independent.
Check how the two branches combine before handoff. No historical data rewrites or live provider calls.

## Implementation plan

1. Preserve the recorded unit of journal lines and the identity of dimension assignments. Validate account settings, calendar dates and amounts. Exercise retry and undo paths.
2. Reconcile provider amounts and ordered or delayed events against persisted payments and Checkout. Exercise delivery failures.
3. Guard stocked lots, allocation and replay of stock releases. Exercise FEFO fallback without duplicating FIFO changes in #14380.
4. Align provider import dates, skipped and deleted quotes, schedule messaging and daily reads. Check preview settlement and rounding.
5. Run the validation commands and test composition with the open warehouse changes. Request independent triage, review and QA on the PR and follow CI.

## Progress

- [x] Verify the grouped cases and coordinate the overlapping warehouse work.
- [x] Protect historical balances, settings and dimensions. `63249fa315`
- [x] Reconcile payments and Checkout. `19afe44699`
- [x] Protect lot and reservation operations. `1ee269458c`, `cd16d076ca`
- [x] Align exchange rates and financial previews. `dc5278687b`
- [x] Check composition with #14380 at `e2d4c1031a`. Git merged cleanly and 181 checks passed against the combined WMS code.
- [x] Run focused regressions including PostgreSQL, compatibility paths and workspace typechecking. Record independent triage, review, QA and CI outcomes on the PR as they complete.
