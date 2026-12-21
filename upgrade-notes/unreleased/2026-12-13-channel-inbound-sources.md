---
pr: 11177
spec: .ai/specs/2026-11-29-channel-inbound-sources.md
---

## Channel inbound sources: migration, permission and rate limit (#11160)

Run `yarn db:migrate`: it adds the nullable columns `communication_channels.inbound_sources` (jsonb) and `inbound_sources_updated_at` (timestamptz). Existing channels keep reading INBOX until a source is selected.

- New ACL feature `communication_channels.channel.inbound_sources.manage` lets a user choose the folders or labels of a shared mailbox (a channel without an owner). The default admin and superadmin roles get it from `yarn mercato auth sync-role-acls` or tenant setup; grant it to custom roles that manage shared mailboxes. Owners of a personal channel change its sources with `communication_channels.connect_user_channel`, the feature they already use to connect it.
- `GET` and `PUT /api/communication_channels/channels/:id/inbound-sources` log in to the mail provider and are rate limited per user and channel; tune it with the optional `RATE_LIMIT_COMMUNICATION_CHANNELS_INBOUND_SOURCES_POINTS`, `_DURATION` and `_BLOCK_DURATION` env vars (defaults 30 requests per 60 seconds, no block).
- **Behaviour change.** The history import job's `resultSummary.importedCount` (progress jobs API) now counts only newly created messages; the new `processedCount` counts every message read, which `importedCount` reported before.
- **Behaviour change.** A history import stopped because the channel's sources changed, the channel was removed or deactivated, or a selected source could not be read now fails with a localized `errorMessage` (in the requesting user's locale) instead of `History import stopped early after N messages: …`.
- **Behaviour change.** When a channel is deactivated or removed while a poll, Gmail push sync or history import is running, the messages of the run that are not yet stored are dropped without a dead-letter entry; nothing is ingested for an inactive channel.

## Rolling back below the channel inbound sources release (#11160)

Communication channels can be narrowed to selected IMAP folders or Gmail labels. A version without this feature reads INBOX again for every channel, so a channel narrowed to, say, `Offers` would silently start collecting the owner's other mail. Before deploying an older version (with or without running down migrations), follow the rollback procedure in the [inbound sources spec](../../.ai/specs/2026-11-29-channel-inbound-sources.md#rollback-procedure): it freezes source changes, backs up every selection, installs a database trigger that keeps narrowed channels paused across reconnects on any version, and restores and resumes them after a re-upgrade. Run it connected as the application's database role, or grant that role `SELECT` on the gate table it creates. The down migration refuses while any channel still has selected sources.

## Guarded failure writes for progress jobs (#11160)

`ProgressService` gains an optional method `failJobGuarded(jobId, input, ctx, transactionGuard)`. It marks a job failed like `failJob`, but runs `transactionGuard` first in the transaction of the write and writes nothing when the guard throws. The communication channels history import uses it so that a provider error is stored only while the channel's inbound sources are unchanged. `failJob` keeps its three-parameter signature.

Action for replacement `ProgressService` implementations: nothing is required to keep compiling. A replacement without `failJobGuarded` gets a generic import failure message without provider text. A replacement built by spreading the default service and overriding only `failJob` inherits the default `failJobGuarded`, so guarded failures skip that override: provide your own `failJobGuarded` that runs the guard in the same transaction as your write, or leave the method out. This part needs no database migration or configuration change.
