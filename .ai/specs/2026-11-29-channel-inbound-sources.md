# Channel inbound sources (IMAP folders, Gmail labels)

Extends: .ai/specs/2026-05-21-email-integration-foundation.md (extension point 3)
Issue: [#11160](https://github.com/open-mercato/open-mercato/issues/11160)

## TLDR

A connected IMAP or Gmail channel ingests its INBOX and nothing else. This spec adds an optional, per-channel `inboundSources` setting: a short list of IMAP mailbox paths or Gmail label ids. With the setting, the built-in poller, Gmail push sync and history import read only those sources. A channel without the setting keeps today's provider calls and cursor shape. The change is additive: new optional adapter fields and methods, a new capability flag, two nullable columns, a new route and a new ACL feature.

## Overview

People connect their own mailbox to the platform mainly for business mail, such as supplier offers. They already sort that mail with a server-side rule, for example "from `@supplier.com` → folder `Offers`". Today the channel cannot use the rule: it reads INBOX, so private mail lands in `external_messages` and the Messages inbox, and mail the rule files outside INBOX is never ingested.

With this change the mailbox owner (or, for a shared channel, a holder of a new elevated feature) picks the folders or labels the channel reads. Source selection is a provider-side filter that runs before any admission policy (#5468 / PR #10292); the two compose.

## Problem Statement

- IMAP (`packages/channel-imap/src/modules/channel_imap/lib/imap-client.ts`): `selectInbox`, `fetchUidRange` and `searchUidsByFromAndSince` all lock `INBOX`. The cursor is `{ uidValidity, uidNext, lastFolder: 'INBOX' }`.
- Gmail (`packages/channel-gmail/src/modules/channel_gmail/lib/adapter.ts`): `users.watch` uses `labelIds: ['INBOX']`; the `messages.list` fallback, its drain and history import pass `labelIds: ['INBOX']`; `history.list` defaults to `labelId=INBOX` with `historyTypes=messageAdded` (`gmail-client.ts`).
- Effects: private INBOX mail is persisted although the business module downstream ignores it (privacy), and mail filed outside INBOX by a rule is never ingested (coverage).
- `.ai/specs/2026-11-22-channel-folder-cursors.md` (#4632, PR #10370) added a cursor store so a host worker can sync extra folders. It widens what a host can sync but cannot narrow what the built-in poller reads. This spec takes #4632's second option (folder scope on the adapter) and does not use that store.

## Resolved decisions (autonomous defaults)

The issue left these open. Each is decided here with the recommended option.

| # | Question | Decision | Rationale |
|---|---|---|---|
| D1 | Where is the setting stored? | Two nullable columns on `communication_channels`: `inbound_sources jsonb` and `inbound_sources_updated_at timestamptz`. | Outside `channel_state`, which the poller replaces on every commit. One row, no join on the hot path. ADDITIVE-ONLY schema change (§8). |
| D2 | Encrypt the column? | No, plaintext like `channel_state` and `external_identifier`. | Folder and label ids are non-secret configuration, carry no message content, and the poller reads them on every tick. Read access is gated by the same owner-only rule as the channel itself. |
| D3 | Meaning of `null`, `['INBOX']` and `[]` | `null` = today's behaviour and calls. An entry matching `INBOX` case-insensitively is canonicalized to the provider's `INBOX` entry (IMAP RFC 3501 §5.1; the Gmail system label id); other entries are case-sensitive. Saving exactly `['INBOX']` stores `null`. An empty list is a validation error. | Keeps one representation of the default, so the byte-for-byte path is the only path for default channels. An empty list would silently stop all ingest; disconnecting is the explicit way to do that. |
| D4 | Maximum entries | 20 entries, each 1..512 characters, no control characters, duplicates removed. | Bounds per-tick provider calls (one STATUS per IMAP folder) and the size of the cursor map. |
| D5 | Stale-write version | `inbound_sources_updated_at`, or `created_at` while the setting has never been changed, sent with the standard optimistic-lock header and checked inside the row lock. Resource kind `communication_channels.channel_inbound_sources`. | `updated_at` moves on every poll, so using it would return false 409s. Falling back to `created_at` gives two concurrent first writes a real conflict instead of last-write-wins. An absent header skips the check (shared helper contract). |
| D6 | Who may change it | Access matrix, checked per channel (the routes declare `requireAuth` only, because the two cases need different features): a **personal** channel is read and changed only by its owner holding `communication_channels.connect_user_channel`; a **shared** (`user_id IS NULL`) channel by a holder of the new feature `communication_channels.channel.inbound_sources.manage`, which needs no other feature. Everyone else gets a masked 404, including admins on another user's personal channel. | Independent delegation: an admin can hand a shared mailbox's sources to someone who connects no mailbox of their own. Separate from `manage`, so it can be granted alone. |
| D7 | How is mail from a removed source kept out once the change is saved? | An **ingest fence**: poll, Gmail push sync and history import ingest messages in batches. Each batch runs inside a fence transaction that reads `inbound_sources_updated_at` with `FOR SHARE` and **keeps that lock until the batch has been written**; the setting change takes `FOR UPDATE` on the same row. Before its `FOR UPDATE`, the save also takes an exclusive transaction advisory lock on the channel, which each batch takes shared; advisory locks queue in arrival order, so once a save is waiting, batches that start later wait behind it instead of starving it. A save therefore waits only for the batches already under the fence, and a batch that starts after the save committed sees the new version and writes nothing: poll and push drop the rest of the page and write no cursor and no error (the next run refetches with the new set), an import stops as a failed job saying the sources changed, worded in the locale of the operator who queued it (the job payload carries that locale; English when it is missing or unsupported). Poll and push cursor commits and poll error writes also require the version to be unchanged. The fence connection is idle inside its transaction while the batch runs, so the fence sets an explicit `SET LOCAL idle_in_transaction_session_timeout` (`OM_CHANNEL_INBOUND_FENCE_IDLE_TIMEOUT_MS`, default 10 min) instead of the pool's 120 s default, and a batch stops starting messages after `OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE` messages (default 10) or `OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS` (default 30 s), whichever comes first; the worker reopens the fence for the rest. The fence is a Kysely transaction, so the ingest's MikroORM work keeps its own transactions and connections; that work never updates or row-locks the channel row. Each holder pins one extra pooled connection for its batch, capped per process (`OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS`, default 4; waiting for a slot holds no connection). A fence transaction that fails to commit after its batch was written is reported to telemetry. | A check before persistence without a held lock leaves a window between check and write. Running the ingest inside one shared transaction would change its error handling (a unique-violation retry inside an outer transaction aborts the whole batch) and its two-transaction compose model. A held shared lock over a short, time-bounded batch closes the window with a bounded connection cost. |
| D8 | Gmail OR over several labels in `messages.list` | Walk the configured label ids one by one (`labelIds: [id]`), with the label index in the drain and import cursors. No `q` built from label names. The drain index points into the configured order, so a label deleted between ticks is skipped together with its page token; the import cursor freezes its label list, and a label that `messages.list` rejects and `labels.list` no longer returns is skipped with its token. | `labelIds` is AND-ed, so one call cannot express OR. Label ids survive renames and need no search-syntax escaping of names, unlike `label:"…"`. A message in two configured labels is listed twice and deduplicated within the page and by the ingest unique key. |
| D9 | Which IMAP folders are rejected | Special-use `\Sent`, `\Drafts`, `\Trash`, `\Junk`, `\All`; a folder literally named `Sent` (case-insensitive) when no mailbox declares `\Sent`; `\Noselect` / `\NonExistent` mailboxes. | Ingest records every message as inbound (#6330); these folders hold outbound or discarded mail. The literal `Sent` rule matches `pickSentMailbox`, which appends sent mail there on servers without SPECIAL-USE. |
| D10 | Which Gmail labels are selectable | `INBOX` and user labels. `SENT`, `DRAFT`, `SPAM`, `TRASH`, `CHAT` are rejected as not inbound; other system labels (`UNREAD`, `STARRED`, `IMPORTANT`, `CATEGORY_*`) are rejected as unsupported. | System state labels are not sources a user files mail into, and they would mix in mail the user did not choose. |
| D11 | Gmail user's own replies in a labelled thread | When the setting is present, a message whose `labelIds` contain `SENT` or `DRAFT` is skipped unless it also carries `INBOX` and `INBOX` is configured. The rule runs on the `messages.get` labels before anything is persisted. | Labelling a conversation in Gmail labels its sent replies and drafts too; ingest would record them as inbound. |
| D12 | Where an added IMAP folder starts | The save reads `STATUS (UIDVALIDITY UIDNEXT)` for each added folder outside the lock and writes that start into the cursor under the lock. A folder without a captured start bootstraps "from now" on the next poll. | Mail filed into the folder between save and next poll is not skipped. Mail already in the folder comes in only through history import, as at connect time. |
| D13 | Folder or label that disappears | The adapter reports it in an additive `HistoryPage.sourceIssues`; the other sources keep syncing. The hub keeps `status` as is and writes `last_error = 'inbound_source_unavailable:<json ids>'`, cleared on the next clean poll. The sources route marks the entry `missing`. Gmail drops missing labels before every history read, fallback walk (which keeps its index into the configured order and skips a missing label with its page token) and watch registration (a watch with no existing label fails as `pushStatus: 'failed'`, `no_inbound_labels`). | Flipping `status` to `error` would gate outbound delivery and other `connected`-only paths for a problem that affects one source. The stable prefix lets the UI show a translated, actionable message. |
| D14 | Gmail push when the setting changes | After the save commits, a channel with `pushStatus = 'active'` re-registers the watch with the new labels, keeping the sync cursor (`historyId`) untouched. Every registration (this one and renewal) **converges on the newest setting**: after the provider call it compares the channel's `inbound_sources_updated_at` under the row lock with the version it registered, and when a newer save committed meanwhile it registers again with the current labels (at most 3 attempts). When the budget runs out with the version still moving, the push keys are stored with `pushReconcilePending = true` (a push-owned key, kept across poll commits) and a reconciliation job for that channel is queued on the renewal queue (60 s delay). The renewal worker re-registers every marked channel, and the channel named by a reconciliation job, regardless of its expiry and keeping the sync cursor; a registration that matches the newest version clears the marker. A failure Gmail reports shows as the existing `pushStatus: 'failed'`; a re-register after a save that throws before Gmail answers, and a retry (attempt 2 or 3) that throws, also mark the channel and queue reconciliation; a channel whose status is not `connected` is not re-registered at save time but marked and reported as `pushStatus: 'deferred'`. An automatic registration (after a save, or a reconciliation) that finds push turned off under the lock stops the watch it just created instead of reactivating push. A tenant-wide channel (`organization_id IS NULL`) is not re-registered automatically (renewal skips such channels too) and keeps its previous labels until push is re-registered; no shared email channel can be connected yet (#4866). | Gmail keeps one watch per mailbox, so the call that finishes last wins; two overlapping saves, or a save and a renewal, could otherwise leave the older label set active. Moving `historyId` to the watch value could step over history not yet synced. |
| D15 | IMAP import with several folders | Search each configured folder (SINCE + FROM chunks), newest first within a folder, folders in configured order, truncated to `maxMessages`. The cursor carries the folder list with each folder's UIDVALIDITY. Every search and every page fetch passes that UIDVALIDITY (when known) to the client, which compares it with the mailbox it selected; a missing value on either side is treated as unknown, not as a change. A folder whose epoch changed (between STATUS and SELECT or between pages) is skipped and its remaining UIDs are dropped from the cursor, so such an import can complete with fewer messages than its candidate total. The poll fetch does the same, keeps the folder cursor (the next STATUS restarts it) and reports the folder in `sourceIssues` meanwhile. | Keeps one SEARCH pass like today. UIDs are not comparable across folders, so a global newest-first order is not available without fetching. |
| D16 | IMAP per-tick cap across folders | The `HARD_CAP` applies to the whole tick. STATUS runs for all configured folders on one connection; idle folders are skipped; the starting folder rotates between ticks (`folderRotation`). | One busy folder cannot starve the others; idle ticks cost one connection. |

## Proposed Solution

### Setting

- `CommunicationChannel.inboundSources: string[] | null` and `CommunicationChannel.inboundSourcesUpdatedAt: Date | null`.
- `ChannelCapabilities.inboundSources?: boolean`. Without it the route rejects the setting (400 `inbound_sources_unsupported`) and the UI hides the action. IMAP and Gmail declare `true`.

### Adapter seams (all optional, §2 additive)

```ts
interface FetchHistoryInput { inboundSources?: string[] | null }
interface ApplyPushNotificationInput { inboundSources?: string[] | null }
interface ImportHistoryInput { inboundSources?: string[] | null }
interface RegisterPushInput { inboundSources?: string[] | null }
interface HistoryPage { sourceIssues?: InboundSourceIssue[] }

interface InboundSourceOption {
  id: string
  name: string
  selectable: boolean
  unselectableReason?: 'not_inbound' | 'not_selectable' | 'unsupported'
}
interface InboundSourceIssue { source: string; code: 'not_found' | 'unavailable'; message?: string }

interface ChannelAdapter {
  listInboundSources?(input: ListInboundSourcesInput): Promise<InboundSourceOption[]>
  prepareInboundSourcesChange?(input: PrepareInboundSourcesChangeInput): Promise<InboundSourcesChangePlan>
  applyInboundSourcesChange?(input: ApplyInboundSourcesChangeInput): Record<string, unknown>
}
```

- `listInboundSources` returns every mailbox (IMAP `LIST`) or label (Gmail `users.labels.list`) with its selectability. The hub validates entries against it.
- `prepareInboundSourcesChange` runs outside the lock and may contact the provider (IMAP `STATUS` for added folders). It returns an opaque plan.
- `applyInboundSourcesChange` is pure and runs under the row lock on the current `channel_state`. It returns the next state.
- `inboundSources` absent or `null` means INBOX exactly as today. Hub callers pass `channel.inboundSources ?? undefined`.
- `GmailWatchInput.labelFilterBehavior?: 'include' | 'exclude'` next to the existing (deprecated by Google) `labelFilterAction?`. The default request body is unchanged; with the setting the adapter sends `labelFilterBehavior`.
- `GmailHistoryListInput.historyTypes?: Array<'messageAdded' | 'labelAdded'>` and `labelId?: string | null` (explicit `null` omits the parameter). `GmailApiClient.listLabels?` (optional so test fakes keep compiling).
- `ImapClient` gains optional `listMailboxes?` and `statusMailboxes?`; `fetchUidRange` and `searchUidsByFromAndSince` accept an optional `mailbox` (default `INBOX`).

### Reading — IMAP

- Default channel: unchanged code path (`selectInbox`, `fetchUidRange` on INBOX, same cursor).
- With the setting: cursor keeps INBOX in the top-level `uidValidity` / `uidNext` (only when INBOX is configured; otherwise those fields are cleared) and other folders in an additive `folders: { [path]: { uidValidity, uidNext } }` map, plus `folderRotation`. `fetchHistory` reconciles the map with the configured set on every call: a folder without a start bootstraps at this poll, a removed folder is dropped. The schema is `.passthrough()`, so a downgrade ignores the map and those folders bootstrap again later.
- One connection per tick issues a STATUS for each configured folder; a folder that fails STATUS or SELECT is reported in `sourceIssues` and keeps its cursor; the others continue.
- Fallback external id outside INBOX for a message without `Message-ID`: `imap:<encodeURIComponent(path)>:<uidValidity>:<uid>@<account>`. INBOX keeps `imap:<uid>@<account>`. Such a message moved between two configured folders may be ingested twice (accepted: no stable identity exists).
- `importHistory` with the setting searches each configured folder (D15).

### Reading — Gmail

- Default channel: unchanged calls (`labelId=INBOX`, `historyTypes=messageAdded`, `labelIds: ['INBOX']`, watch `labelIds: ['INBOX']` with `labelFilterAction: 'include'`).
- With the setting:
  - `history.list` without `labelId`, with `historyTypes=messageAdded&historyTypes=labelAdded`. A `messagesAdded` entry counts when its `labelIds` (when present) intersect the set; a `labelsAdded` entry counts only when its added `labelIds` intersect the set. Candidates are deduplicated, fetched with `messages.get`, and kept only when the fetched `labelIds` intersect the set and D11 does not skip them. Skipped candidates count as processed for the cursor.
  - On 404 (expired `historyId`), the `messages.list` fallback walks configured labels one by one (D8) with `pendingMessagesLabelIndex` in the drain state.
  - `importHistory` walks (sender group × label) pairs; the import cursor gains `labelIndex` (version 2 cursor only when the setting is present).
  - `registerPush` watches the configured labels with `labelFilterBehavior: 'include'`; `applyPushNotification` passes `inboundSources` into its own `fetchHistory` call.
  - Once per poll with the setting, `users.labels.list` checks that configured labels exist; missing ones go to `sourceIssues` and are left out of the walk.

### Changing the setting

`PUT /api/communication_channels/channels/{id}/inbound-sources`:

1. Auth, body validation, rate limit, mutation guard, channel lookup in tenant + organization scope, access matrix (D6; anything else → 404), capability check.
2. `listInboundSources` from the provider; canonicalize (IMAP `inbox` → `INBOX`), deduplicate, reject unknown (`unknown_source`) and unselectable (`not_inbound`, `not_selectable`, `unsupported`) entries as field errors (422). `['INBOX']` → `null`.
3. `prepareInboundSourcesChange` outside the lock.
4. `withLockedChannel`: optimistic-lock check (D5); the selection under the lock must equal the one validated in step 2, otherwise 409 `inbound_sources_changed` (so every added source has the start captured in step 3, D12); `applyInboundSourcesChange` on the current state; write `inbound_sources` and `inbound_sources_updated_at = max(now, previous + 1 ms)` (strictly increasing, so two saves never share a version). From this commit on, the ingest fence (D7) stops workers that started from the previous setting. A database lock timeout while waiting behind fence batches answers 503 `channel_busy`.
5. Gmail with `pushStatus = 'active'`: re-register the watch, keeping the sync cursor and converging on the newest setting (D14).
6. Emit `communication_channels.channel.inbound_sources_changed` (no payload content beyond ids and counts).

The route runs the change as the registered command `communication_channels.channel.set_inbound_sources` (not undoable), so command interceptors apply and the action log records the selection before and after. Both inbound-sources routes are rate limited per tenant, user and channel (default 30 requests per 60 s, `RATE_LIMIT_COMMUNICATION_CHANNELS_INBOUND_SOURCES_*`), because each request logs in to the mail provider. History import is covered by the ingest fence (D7).

`fetchHistory` of Gmail on the next tick drops pending page tokens from the old set when applying (done by `applyInboundSourcesChange`): `pendingHistoryPageToken`, `pendingMessagesPageToken`, `pendingMessagesLabelIndex` are removed; `historyId` and `pendingMessagesHistoryIdSnapshot` are kept, so the fetch restarts the same window with the new set.

## Architecture

```mermaid
flowchart LR
  UI[Profile: Inbound sources dialog] -->|GET/PUT inbound-sources| R[Route]
  R -->|listInboundSources / prepare| A[Adapter IMAP or Gmail]
  R -->|withLockedChannel: apply + columns| DB[(communication_channels)]
  R -->|Gmail push active| PR[pushRegister keepSyncCursor]
  P[poll-channel worker] -->|fetchHistory inboundSources| A
  G[gmail-history-sync] -->|applyPushNotification inboundSources| A
  I[channel-import-history] -->|importHistory inboundSources| A
  P -->|ingest batches under FOR SHARE fence| F[Ingest fence]
  G -->|same| F
  I -->|same| F
  F -->|FOR SHARE vs save's FOR UPDATE| DB
  P -->|commit if sync state and inbound_sources_updated_at unchanged| DB
  G -->|same check| DB
  PR -->|stale after 3 attempts: pushReconcilePending + job| RW[gmail-renew-watch]
  RW -->|re-register newest labels| PR
```

## Data Models

`communication_channels` (core, module `communication_channels`):

| Column | Type | Notes |
|---|---|---|
| `inbound_sources` | `jsonb null` | Array of strings; `null` = default (INBOX). |
| `inbound_sources_updated_at` | `timestamptz null` | Version of the setting; does not move on polls. |

Additive migration with both columns nullable and no default; module snapshot updated. No backfill.

Cursor additions (JSON inside `channel_state`, only for channels with the setting): IMAP `folders`, `folderRotation`; Gmail `pendingMessagesLabelIndex`. Push-owned key `pushReconcilePending` (D14). Import cursors with the setting: Gmail version 2 (`labels`, `labelIndex`), IMAP version 2 (`folders` with UIDVALIDITY, `remaining` per folder, `maxMessages`). Default channels keep the version 1 import cursors.

## API Contracts

### `GET /api/communication_channels/channels/{id}/inbound-sources`

Guard: `requireAuth`, rate limit, then the D6 access matrix per channel: personal → owner with `communication_channels.connect_user_channel`; shared → `communication_channels.channel.inbound_sources.manage`; otherwise 404.

200:

```json
{
  "channelId": "uuid",
  "supported": true,
  "inboundSources": ["Offers"] ,
  "effectiveSources": ["Offers"],
  "version": "2026-11-29T10:00:00.000Z",
  "available": [
    { "id": "INBOX", "name": "INBOX", "selectable": true },
    { "id": "Offers", "name": "Offers", "selectable": true },
    { "id": "Sent", "name": "Sent", "selectable": false, "unselectableReason": "not_inbound" }
  ],
  "missing": [],
  "providerError": null
}
```

`supported: false` returns `available: []`. A channel that is not readable returns `providerError: { code: 'channel_not_connected' }`, and a provider failure while listing returns `providerError: { code: 'provider_unavailable' }`, both with 200 and `available: []`, so the dialog can show the stored setting. Errors: 400 invalid id, 401, 404 not found or not manageable, 429 rate limited. The lookup is scoped to the caller's organization plus tenant-wide (`organization_id IS NULL`) channels; a caller without an organization in the token reaches tenant-wide channels only, never another organization's or tenant's.

### `PUT /api/communication_channels/channels/{id}/inbound-sources`

Same guards. Header `x-om-ext-optimistic-lock-expected-updated-at: <version>` (optional). Body (strict):

```json
{ "inboundSources": ["Offers", "INBOX"] }
```

`null` restores the default. 200 `{ channelId, inboundSources, version, unchanged, pushStatus?: 'active' | 'failed' | 'deferred', issues? }` (`unchanged: true` when the selection equals the stored one; `issues` lists added sources whose start could not be captured). Errors: 400 invalid id or unsupported provider (`code: 'inbound_sources_unsupported'`), 401, 404 not found or not manageable, 409 optimistic-lock conflict (standard body), 409 `channel_not_connected`, 409 `inbound_sources_changed` (another save changed the selection between validation and the row lock; reload and retry), 422 validation (`fieldErrors` keyed `inboundSources` or `inboundSources.<index>` with translated messages, plus `codes` per entry: `empty`, `too_many`, `invalid_entry` for body validation; `unknown_source`, `not_inbound`, `not_selectable`, `unsupported` against the provider's list), 429 rate limited, 502 provider unavailable, 503 `channel_busy` (the row lock could not be taken within the database lock timeout because ingest batches hold it).

### `GET /api/communication_channels/me/channels`

Each row gains `inboundSources: string[] | null`, `inboundSourcesVersion: string | null` and `supportsInboundSources: boolean`. Additive response fields.

### ACL and events

- Feature `communication_channels.channel.inbound_sources.manage` (§10 new id), granted to `superadmin` and `admin` in `defaultRoleFeatures`; existing tenants via `yarn mercato auth sync-role-acls`.
- Event `communication_channels.channel.inbound_sources_changed` (§5 new id, category `lifecycle`, like `channel.visibility_changed`; payload carries ids and counts only).

## UI/UX

Shared channels: the setting is API-only for now (`GET` / `PUT /channels/{id}/inbound-sources` with `channel.inbound_sources.manage`); the admin channel list shows push channels only and no shared email channel can be connected from the UI yet (#4866), so the dialog lives on the profile page.

Profile → Communication channels: a row action "Inbound folders" (IMAP) / "Inbound labels" (Gmail), shown when `supportsInboundSources`. The dialog loads `GET inbound-sources`, lists selectable sources as checkboxes (INBOX first), shows unselectable ones disabled with the reason, shows configured entries that no longer exist as "missing" with a remove option, and explains that mail already in a newly selected source comes in through "Import history". Save uses `useGuardedMutation` with the version header; a 409 is surfaced with `surfaceRecordConflict`. `Cmd/Ctrl+Enter` saves and `Escape` closes. The channel row shows a translated warning when `lastError` starts with `inbound_source_unavailable:`. All strings are in every locale file.

## Configuration

- `OM_CHANNEL_INBOUND_FENCE_BATCH_SIZE` (default 10): messages ingested per fence batch.
- `OM_CHANNEL_INBOUND_FENCE_BATCH_BUDGET_MS` (default 30000): a batch starts no new message after this time.
- `OM_CHANNEL_INBOUND_FENCE_IDLE_TIMEOUT_MS` (default 600000): `idle_in_transaction_session_timeout` of the fence transaction.
- `OM_CHANNEL_INBOUND_FENCE_MAX_HOLDERS` (default 4, never above `DB_POOL_MAX / 2` so every holder can get its ingest connection): concurrent fence holders per process; each pins one pooled connection for its batch.
- With the opt-in `DB_LOCK_TIMEOUT_MS`, keep it above the batch budget plus the slowest single-message ingest (a batch stops starting messages after the budget but finishes the one in progress). Below that, a save answers 503 `channel_busy`, a poll whose fence wait or cursor commit fails is handled as a transient poll failure (cursor kept, error recorded, retried with backoff), a push sync job is retried by the queue, and an import job fails with the error.
- `RATE_LIMIT_COMMUNICATION_CHANNELS_INBOUND_SOURCES_{POINTS,DURATION,BLOCK_DURATION}`: route rate limit (default 30 per 60 s).
- `OM_CHANNEL_IMAP_HARD_CAP_PER_POLL` bounds the whole tick across folders.

## Alternatives Considered

- Marker key in `channel_state` for D7: works, but every adapter must carry it forward, and default channels would gain a key. Rejected for the column check.
- Gmail `q` with `label:"name" OR …`: one call per page, but depends on label names and search escaping and breaks on rename mid-drain. Rejected (D8).
- Host-worker cursor store (#10370): solves a different problem (wider sync for hosts) and cannot narrow the poller.
- Per-folder rows in a new table: unnecessary while the cursor is written only by `fetchHistory` under the channel lock.

## Migration & Backward Compatibility

- §2 types: only optional fields and optional methods; `ChannelCapabilities.inboundSources` optional.
- §5 events: one new event id.
- §7 routes: one new route path; `me/channels` gains fields only.
- §8 database: two nullable columns, additive migration.
- §10 ACL: one new feature id.
- A channel with `inbound_sources IS NULL` makes the same provider calls with the same parameters and writes the same cursor shape as before.
- Accepted runtime change for every polled, push or import channel, default channels included (any channel can be narrowed while a run is in flight): ingest runs in fence batches, which take one extra pooled connection per batch and share a per-process holder cap (D7). Throughput and connection budget are covered in the risks table. Unit tests pin the default request parameters and cursor keys for both adapters.
- Downgrade: old code ignores the columns and the `folders` map (passthrough) and reads **INBOX again**. For a channel configured to read only, say, `Offers`, that would silently resume collecting personal mail, so a rollback follows the procedure below.

### Rollback procedure

Run before deploying a version without this feature, and before running any down migration (the down migration drops `inbound_sources`, which step 1 reads). It pauses every channel whose selected sources exclude INBOX (for those, the old version would read mail the owner chose to keep out); channels whose selection includes INBOX only lose coverage of their other sources on the old version and can stay active. Poll, push sync and history import all skip inactive channels, and ingest refuses an inactive channel in the old version too.

1. **Identify and pause in one statement**, immediately before the deploy (so a selection narrowed in between is not missed), and save every returned row, including the setting itself: `UPDATE communication_channels SET is_active = false, last_error = 'inbound_sources_paused_for_rollback' WHERE inbound_sources IS NOT NULL AND NOT (inbound_sources @> '["INBOX"]'::jsonb) AND deleted_at IS NULL AND is_active = true RETURNING id, tenant_id, organization_id, user_id, provider_key, inbound_sources, inbound_sources_updated_at;`
2. **Keep the window short**: deploy right after step 1; a narrowing saved after step 1 on the new version is caught by re-running step 1 just before the switch.
3. **Clean the kept Gmail channels** (selections that include INBOX stay active): remove the fallback keys that belong to a per-label walk, so the old version does not replay a page token from another query: `UPDATE communication_channels SET channel_state = channel_state - 'pendingMessagesPageToken' - 'pendingMessagesLabelIndex' - 'pendingHistoryPageToken' WHERE provider_key = 'gmail' AND inbound_sources IS NOT NULL AND is_active = true;` (`historyId` and `pendingMessagesHistoryIdSnapshot` stay, so the old version restarts the same window with its INBOX calls instead of replaying a page token from the label queries).
4. **Revert the schema only if needed, from this version, before deploying the older one**: the down migration of this version refuses while any channel still has selected sources; to run it anyway, keep the step 1 rows, set `inbound_sources = NULL` for every remaining row, then run it. Then **deploy** the older version. The paused channels stay paused and also cannot send (outbound requires an active channel); Gmail watches still deliver notifications, which the push worker skips for inactive channels.
5. **Resume** only after re-upgrading to a version with this feature. If the columns were dropped and re-created, first restore each saved row's `inbound_sources` and `inbound_sources_updated_at` from step 1; then: `UPDATE communication_channels SET is_active = true, last_error = NULL WHERE id IN (<saved ids>) AND deleted_at IS NULL AND inbound_sources IS NOT NULL AND last_error = 'inbound_sources_paused_for_rollback';` (the `inbound_sources IS NOT NULL` guard keeps a channel whose setting was not restored paused instead of reading INBOX). Gmail channels that stayed active were re-watched by the old version with INBOX only; mark them for reconciliation so the label watch comes back without waiting for renewal: `UPDATE communication_channels SET channel_state = channel_state || '{"pushReconcilePending": true}'::jsonb WHERE provider_key = 'gmail' AND inbound_sources IS NOT NULL AND channel_state->>'pushStatus' = 'active' AND deleted_at IS NULL;` Polling resumes from the stored cursors; selected folders without a usable cursor bootstrap from now. If the rollback is permanent, tell the owners: their channels stay paused until they remove the setting on a version that has it. Reconnecting on the old version reactivates the channel and reads INBOX again, so warn owners not to reconnect while the rollback lasts.
- Out of scope: per-folder host cursors (#4632 / #10370), removing already-ingested mail when the setting narrows, sender admission (#5468 / #10292), shared-mailbox receive-only mode (#4866), channel-ms365 (#5898 can implement the same seams later).

## Risks & Impact Review

| Failure scenario | Severity | Area | Mitigation | Residual risk |
|---|---|---|---|---|
| A poll, push sync or import that started before the setting narrowed ingests messages from a removed source | High | Privacy | Ingest fence (D7): batches hold `FOR SHARE` until written, the save takes `FOR UPDATE`; no message, cursor or error from a stale run after the save commits. | Narrowing does not remove stored mail (out of scope). A single message whose ingest outlasts the fence's idle timeout (default 10 min), or a fence session ended by the server, loses the lock mid-message; a save can commit in that gap and that one message lands. The fence reports the failed commit to telemetry. |
| A save waits behind fence batches | Low | Latency | The save's exclusive advisory lock queues ahead of later batches (FIFO), so it waits only for the batches already holding the fence, each bounded by size and a 30 s budget. | Other `FOR UPDATE` writers of the row (poll commit, disconnect) do not take the advisory lock and can still wait behind overlapping batches; they are retried or user-initiated. |
| The fence session times out mid-batch and releases the lock | Medium | Privacy | Explicit `idle_in_transaction_session_timeout` of 10 min on the fence transaction, far above the 30 s batch budget; commit failures are reported. | A single message whose ingest runs longer than the idle timeout. |
| Fence holders exhaust the connection pool | Medium | Availability | One extra connection per holder, capped per process; slot waits hold no connection; batches are short. | A job under the fence needs two connections while `OM_WORKERS_DB_CONNECTION_BUDGET` assumes one; budget `DB_POOL_MAX` for poll + push + import concurrency plus the holder cap, per `packages/queue/AGENTS.md` → Connection Budget. |
| The holder cap throttles ingest throughput | Medium | Latency | The cap applies to every polled, push or import channel (default channels included, since any channel can be narrowed mid-run); batches are small and time-bounded. | With the default cap of 4, at most four batches ingest per process at a time, so one tenant's slow ingest can delay others; raise the cap together with `DB_POOL_MAX` for large deployments. |
| Rollback to a version without this feature resumes reading INBOX for narrowed channels | High | Privacy | Documented rollback procedure that pauses those channels first and resumes them only after re-upgrading. | Depends on operators following the procedure; there is no automatic guard in older versions. |
| Overlapping saves or a renewal leave Gmail watching an older label set | Medium | Coverage / privacy | Registration re-checks the setting's version after the provider call and re-registers with the newest labels; when the attempt budget runs out, or a re-register after a save throws, the channel is marked `pushReconcilePending` and the named channel is reconciled by the renewal worker (D14). | Until the reconciliation run (about a minute; if that run fails, for example while the channel is still in `error`, the marker stays and the daily renewal sweep retries), Gmail notifies for the previous labels; history sync still filters by the saved labels, so no wrong mail is ingested, only notification latency for the new labels. |
| Repeated requests to the sources routes cause provider logins and lockouts | Low | Availability | Rate limit per tenant, user and channel. | Per-process memory fallback when no shared store is configured. |
| A change to a shared mailbox's sources leaves no trace | Low | Accountability | Registered command with an action-log entry (before / after). | — |
| Mail filed into an added IMAP folder between save and next poll is skipped | High | Coverage | Start captured at save from STATUS (D12). | If STATUS fails at save, the folder bootstraps from now at the next poll; the response reports it. |
| Gmail watch re-register moves `historyId` past unsynced history | High | Coverage | Re-register keeps the sync cursor (D14). | The same issue exists for ordinary register/renew today (see "Related bug"). |
| User's own replies in a labelled Gmail thread ingested as inbound | Medium | Data quality | D11 SENT/DRAFT rule before persistence. | A self-addressed message that only carries SENT and the label is skipped; acceptable. |
| A configured folder or label is deleted on the provider | Medium | Coverage | `sourceIssues` → `last_error` prefix, UI warning, other sources keep syncing (D13). | Mail filed into a re-created folder with a new UIDVALIDITY bootstraps from now. |
| IMAP message without Message-ID moved between two configured folders | Low | Duplicates | Folder-qualified fallback key avoids collisions between different messages. | The same message may be ingested twice. |
| Busy folder starves others | Low | Latency | Tick-wide cap with rotating start (D16). | — |
| More Gmail quota use with the setting | Low | Cost | `labels.list` once per poll and per push sync (1 unit each); history without `labelId` returns more records, so a tick reads at most 10 history pages and keeps its place in `pendingHistoryPageToken`. | — |
| Cross-tenant or cross-user change | High | Security | Tenant + organization scoped lookup, D6 access matrix (owner with `connect_user_channel` for personal channels, the elevated feature alone for shared ones), 404 masking. | — |

### Related bug (outside this spec)

`commands/push-register.ts` applies `channelStatePatch.historyId` from `users.watch` whenever the sync state did not change while the watch call ran. If the channel's `historyId` is behind the mailbox (history not yet synced), register/renew moves it forward and that history is never fetched. This spec only prevents it for the re-register it triggers; the general case needs its own issue.

## Implementation Plan

### Phase 1 — Hub contract, storage, route

1.1 Types and capability in `lib/adapter.ts`; columns, migration and snapshot; ACL feature, `defaultRoleFeatures`, event.
1.2 `lib/inbound-sources.ts` (validation, canonicalization, version token); `commands/set-inbound-sources.ts`; `GET`/`PUT` route; `me/channels` fields.
1.3 Poll worker, Gmail push sync and import worker pass `inboundSources`; commit checks `inbound_sources_updated_at`; `sourceIssues` → `last_error`; `pushRegister` passes `inboundSources` and supports keeping the sync cursor.
1.4 Unit tests: validation, route authorization and conflicts, worker commit discard, push-register cursor handling. Test-seed adapter declares the capability for integration tests.

### Phase 2 — IMAP adapter

2.1 Client: `listMailboxes`, `statusMailboxes`, `mailbox` option on fetch and search.
2.2 Adapter: `listInboundSources`, `prepare`/`apply`, multi-folder `fetchHistory`, folder-qualified fallback key, multi-folder `importHistory`.
2.3 Unit tests including the unchanged default path (same calls, same cursor keys).

### Phase 3 — Gmail adapter

3.1 Client: `listLabels`, `historyTypes`, `labelId: null`, `labelFilterBehavior`.
3.2 Adapter: `listInboundSources`, `apply`, history filter with labelAdded, SENT/DRAFT rule, per-label fallback and import, watch labels, push pass-through, missing-label check.
3.3 Unit tests including the unchanged default path.

### Phase 4 — UI, docs, QA

4.1 Profile dialog and warning, i18n in all locales.
4.2 Integration tests (below); update `packages/channel-gmail/AGENTS.md` (import scope), `packages/channel-imap/AGENTS.md`, `packages/queue/AGENTS.md` (connection budget), `apps/docs/docs/framework/modules/building-communication-channel-provider.mdx` (the provider seam) and `apps/docs/docs/user-guide/communication-channels.mdx` (the user flow), `.ai/qa/scenarios/TC-CHANNEL-EMAIL-032-gmail-import-history.md` and a new manual scenario `TC-CHANNEL-EMAIL-035-inbound-sources.md`.
4.3 Full validation gate.

## Integration coverage

| Surface | Cases (TC-CHANNEL-EMAIL-035) |
|---|---|
| `GET /channels/{id}/inbound-sources` | 401 without token; 400 invalid id; 404 for a missing channel and for another user's channel; 200 for an own test-seed channel with `supported`, `available`, `version`. |
| `PUT /channels/{id}/inbound-sources` | 401; 422 for an empty list, more than 20 entries, an unknown entry and a non-inbound entry; 200 for a valid set, then `GET` returns it; `['INBOX']` stores `null`; 409 with a stale version; 200 after an unrelated channel write that moves `updated_at` (poll-style write does not conflict); 404 for another user's channel. |
| `GET /me/channels` | Rows include `inboundSources: null`, `inboundSourcesVersion`, `supportsInboundSources`. |
| Scope isolation (GET and PUT) | A personal channel and a shared channel of another organization in the same tenant, and a channel of another tenant, all answer 404 to an admin of organization A, and a foreign PUT changes nothing. |
| Migration | `migrations/__tests__/Migration20261129120000_communication_channels.test.ts` pins the SQL; the `.pg.test.ts` variant checks against real PostgreSQL (`OM_PG_INTEGRATION=1`) that down refuses while a channel has selected sources, then runs down, down again, and up on a table with rows. |
| Rate limit | Both routes use the shared `checkRateLimit` (covered by its own tests); a 429 is not exercised in TC-035 because 31 provider calls per case would slow the suite. |
| Shared-channel access matrix (GET and PUT) | Shared test-seed channel: admin (holds the elevated feature) 200; employee 404; a user holding only the elevated feature 200 (independent delegation) and 404 on a personal channel; a user holding only `connect_user_channel` 404. Personal-channel ownership stays covered above. |
| Profile UI | The action is visible for a supporting channel; the dialog saves a selection and shows it after reload. |

Provider behaviour (IMAP folders, Gmail labels, SENT/DRAFT rule, cursor reconciliation, push pass-through, default-path parity) needs a live mailbox for end-to-end checks; it is covered by adapter and worker unit tests and by the manual scenario. The ingest fence is covered against a real PostgreSQL (`lib/__tests__/inbound-sources-fence.integration.test.ts`, `OM_PG_INTEGRATION=1`): a save started while a batch is paused after its check and before persistence waits until the batch is written, a batch that starts after the save writes nothing, the ingest commits on its own connection, the holder cap and batch limits are honoured, and a batch that starts while a save waits queues behind it (no starvation); a guard test keeps the code that runs under the fence free of writes and locks on the channel row; worker unit tests cover that poll, push and import write no message, cursor or error for a stale batch, and that each of the three workers persists every message while its fence batch is open (with a batch size of 1, one batch per message), so the PostgreSQL interleaving above applies to each worker's own ingest. Watch convergence is covered by push-register and renewal-worker unit tests (overlapping save, exhausted budget marks and schedules reconciliation, the reconciliation run registers the newest labels, clears the marker and keeps the cursor).

## Acceptance criteria

- A channel without the setting behaves exactly as today: same API calls, same cursor shape.
- With `Offers` selected, a message only in INBOX is never persisted; a message delivered to, moved into or labelled `Offers` is ingested once.
- The user's own reply in an `Offers`-labelled Gmail conversation is not ingested as inbound.
- A `Message-ID` present in two selected sources is ingested once; two IMAP messages without `Message-ID` in different folders are both ingested.
- Changing the setting re-ingests nothing and skips no mail that arrived in a still-selected source; after the save commits, no poll, push sync or import that started from the previous setting persists another message, cursor or error from a removed source (the only documented exception is a batch whose fence session is ended by the 10-minute idle timeout, which the 30 s batch budget keeps out of reach in practice).
- Gmail push sync honours the setting; watch registration and renewal converge on the newest saved setting and keep the sync cursor, including after the retry budget is exhausted (reconciliation marker and scheduled retry).
- Unknown and non-inbound sources are rejected; a source that disappears shows in channel health with an actionable message.
- Access follows the D6 matrix within tenant and organization scope; an adapter without the capability rejects the setting; a stale write returns 409 and a background poll does not cause one.
- Threading and outbound-echo dedup keep working for replies in a selected source.
- The rollback procedure pauses every channel whose selected sources exclude INBOX before a downgrade and resumes exactly those channels, with their selection restored, after re-upgrading; the down migration refuses while any channel still has selected sources.

## Final Compliance Report

- Additive only (§2, §5, §7, §8, §10); default channels keep calls and cursor shape.
- Tenant and organization scoping on every lookup; owner-only personal channels; elevated feature for shared channels; mutation guard on the write route; optimistic locking with a dedicated version.
- No direct cross-module ORM relations; provider logic stays in provider packages.
- New user-facing strings go through locale files; DS tokens only in the dialog.

## Changelog

- 2026-11-29 — Proposed per-channel inbound sources for IMAP folders and Gmail labels (#11160), with resolved decisions D1–D16.
- 2026-11-29 — Revised after the specification review on #11176: ingest fence for poll, push and history import (D7), rollback procedure, watch registration converges on the newest setting (D14), explicit shared-channel access matrix with independent delegation (D6), acceptance criteria. Also folded in the security review of the implementation branch: rate limit on both routes, the change runs as a registered, action-logged command, INBOX canonicalized case-insensitively for both providers (D3).
- 2026-11-29 — Second specification review on #11176: the fence now holds `FOR SHARE` across each bounded ingest batch (no check-to-write window), and watch registration that exhausts its attempts marks the channel `pushReconcilePending` and schedules a reconciliation run.
- 2026-11-29 — Tightened after an independent review: explicit idle timeout and time budget for fence batches, honest bound on how long a save can wait, reconciliation also after a re-register that throws, rollback limited to selections without INBOX and keyed by saved ids, shared channels API-only for now, contract and data-model details aligned with the code.
- 2026-11-29 — Second independent review: rollback steps ordered before any down migration with a Gmail cursor cleanup step, lock-timeout outcome (503) and throughput and connection-budget risks documented, a 409 when the selection changes between validation and the lock, strictly increasing versions, Gmail fallback indexes the configured label order and the watch skips deleted labels, automatic re-registers never reactivate push that was turned off, tenant-wide push gap stated, contract details aligned.
- 2026-11-29 — Third independent review: the save takes an exclusive advisory lock that batches take shared, so it cannot be starved; reconciliation also after a throwing retry and `deferred` for a non-connected channel; scope-isolation and migration up/down coverage; rollback identifies and pauses in one statement right before the deploy; tenant-wide lookup semantics and the accepted fence cost for default channels stated.
- 2026-11-29 — Fourth independent review: the down migration refuses while any channel has selected sources and the rollback saves and restores the setting before resuming, Gmail history cleanup in the rollback, lock-timeout requirements and worker outcomes, bounded Gmail history pages per tick, GET `providerError` codes.
- 2026-11-29 — Fifth independent review (no blocker, no major): rollback step order for the down migration, the poll cursor commit also takes the transient failure path, validation codes for body errors, provider and user documentation added to Phase 4, IMAP import re-checks UIDVALIDITY per page.
- 2026-11-29 — Sixth independent review (no blocker, no major; second clean round in a row): daily-sweep fallback for a failed reconciliation stated, rollback re-marks kept Gmail channels for reconciliation, holder cap bounded by half the pool, minor text fixes.
- 2026-11-29 — Implemented phases 1–4: hub contract, `inbound_sources` columns and migration, `GET`/`PUT /channels/{id}/inbound-sources`, `communication_channels.channel.inbound_sources.manage`, worker commit checks and `sourceIssues`; IMAP multi-folder polling and import; Gmail label history, fallback, import and watch; profile dialog; TC-CHANNEL-EMAIL-035 (automated and manual). D3 canonicalization made provider-agnostic.
- 2026-11-29 — Security review follow-ups (om-auto-sec-report-pr, 0 blocker / 0 major): history import stops when the setting changes mid-run; rate limit on both routes; the change runs as a registered, action-logged command using the command optimistic-lock helper; Gmail skips a candidate whose fetched message carries no labels; IMAP folder cursors tolerate any mailbox name.
- 2026-11-29 — Implementation review on #11177: IMAP searches and fetches verify UIDVALIDITY on the selected mailbox (D15), a Gmail label deleted during an import is skipped with its page token (D8), and the import stop message uses the operator's locale (D7).
- 2026-11-29 — Seventh independent review (no blocker, no major): residual risk of one message outlasting the fence idle timeout stated, a SELECT without UIDVALIDITY is not treated as an epoch change, a Gmail label skipped during an import leaves the frozen label list.
- 2026-11-29 — Eighth independent review (no blocker, no major; second clean round in a row after the #11177 review): an epoch mismatch on poll is reported as a source issue, a STATUS without UIDVALIDITY is not read as a rebuild, and an import that drops a rebuilt folder may finish below its candidate total.
- 2026-11-29 — Worker-level coverage for D7: poll, Gmail push sync and import each assert that every message is persisted inside an open fence batch (#11176 re-review).
