---
pr: 11177
spec: .ai/specs/2026-11-29-channel-inbound-sources.md
---

## Rolling back below the channel inbound sources release (#11160)

Communication channels can be narrowed to selected IMAP folders or Gmail labels. A version without this feature reads INBOX again for every channel, so a channel narrowed to, say, `Offers` would silently start collecting the owner's other mail. Before deploying an older version (with or without running down migrations), follow the rollback procedure in the [inbound sources spec](../../.ai/specs/2026-11-29-channel-inbound-sources.md#rollback-procedure): it freezes source changes, backs up every selection, installs a database trigger that keeps narrowed channels paused across reconnects on any version, and restores and resumes them after a re-upgrade. Run it connected as the application's database role, or grant that role `SELECT` on the gate table it creates. The down migration refuses while any channel still has selected sources.

## Guarded failure writes for progress jobs (#11160)

`ProgressService` gains an optional method `failJobGuarded(jobId, input, ctx, transactionGuard)`. It marks a job failed like `failJob`, but runs `transactionGuard` first in the transaction of the write and writes nothing when the guard throws. The communication channels history import uses it so that a provider error is stored only while the channel's inbound sources are unchanged. `failJob` keeps its three-parameter signature.

Action for replacement `ProgressService` implementations: nothing is required to keep compiling. A replacement without `failJobGuarded` gets a generic import failure message without provider text. A replacement built by spreading the default service and overriding only `failJob` inherits the default `failJobGuarded`, so guarded failures skip that override: provide your own `failJobGuarded` that runs the guard in the same transaction as your write, or leave the method out. No database migration or configuration change is required.
