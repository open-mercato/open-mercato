# Checkpoint 2 — Step 2.1 (TC-CGRP-037) and the UI pass

**Date:** 2026-12-18
**Runner:** local, `yarn test:integration:ephemeral` (ephemeral app + Postgres on this worktree, app on :5001)

| Run | Result |
|-----|--------|
| `--filter 'TC-CGRP-0(18|33|35|36|37)'` (first run) | TC-CGRP-018, 033, 035, 036 pass; TC-CGRP-037 ledger and scoped-operator tests pass; 2 TC-CGRP-037 tests failed on harness issues: the Enterprise GDPR notice covers the edit dialog's hold checkbox at 390 px, and the narrow person page hides its tab rail behind the Details/Activity switch; the 60 s default timeout was also too short for the long company test |
| `--filter 'TC-CGRP-037'` (after the fixes: dismiss the notice, open Activity first on a narrow person page, per-test timeouts) | 4/4 pass (9.2 min) |

Screenshots (`checkpoint-2-artifacts/`): company empty state, prepaid warning under the Polish locale with the undo bar, `available < 0` warning, on-hold account at 390 px, release entry with the translated reason and "View order", person with a company (desktop and 390 px), and the credit.manage operator's view (Create and Edit, no Adjust).

Observed outside this card: a toast "Access denied: this area requires the role admin" shows for the scoped operators on the company page; it comes from another widget on the host page, not from the credit panel (the panel renders and its requests succeed).
