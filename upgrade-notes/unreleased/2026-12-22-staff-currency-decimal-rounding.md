---
issue: 9429
---

## Staff time-tracking amounts round to currency decimals (#7324 / #9429)

No database migration.

- **Staff timesheets and reports:** Live time-entry costs, project financials, and unlocked/draft report totals now round half-up to the currency's configured or ISO 4217 decimal places (for example, `0` for `JPY`, `2` for `PLN`, `3` for `KWD`, falling back to `2` when unknown) instead of rounding every currency to `2` decimals.
- **Impact on closed reports:** Reports closed before upgrading retain their frozen stored amounts in the sheet view, CSV, and PDF exports (for example, a closed `JPY` report showing `1542.78`). Unlocking such a report without editing entries recomputes line amounts and totals at the currency's decimal places (for example, `925.5` + `617.28` becomes `926` + `617` = `1543` `JPY`), so the unlocked report total can differ from previously issued invoices.
- **Action:** Review closed reports in non-2-decimal currencies (`JPY`, `KWD`, etc.) before unlocking them after upgrading; leave finalized reports locked if their totals must continue matching already-issued invoices.
