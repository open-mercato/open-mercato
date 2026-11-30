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
| D7 | How is mail from a removed source kept out once the change is saved? | An **ingest fence bound to each write**: poll, Gmail push sync and history import pass the setting version they started from (`expectedInboundSourcesVersion`) to `communication_channels.message.ingest_inbound`, and every write transaction up to and including the message write runs the check first: a shared transaction advisory lock on the channel, then `inbound_sources_updated_at` read with `FOR SHARE`; a different version or a deleted channel aborts that transaction with `InboundSourcesChangedError`. The check covers the hub's conversation and contact writes and, through an optional `composeTransactionGuard` runtime-context hook of `messages.messages.compose` (run first inside its transaction), the transaction that writes the message itself. The `ExternalMessage`, link (including its full `channelPayload`) and thread-mapping rows written after compose complete a message that compose already accepted and carry no check. The thread matcher's `last_seen_at` bump of a matched token runs before compose without a check; it is a retention hint for the token, not tenant-visible data, so a stale run can at most extend a token's lifetime. The setting change takes the same advisory lock exclusively, then `FOR UPDATE` on the row. A write therefore either commits before the save (the save waits for it) or sees the new version and writes nothing; advisory locks queue in arrival order, so writes that check while a save waits queue behind it instead of starving it. Losing a database session rolls back the write on that session together with its lock, so a lost session is never followed by a stale write. Poll and push stop the page and write no cursor and no error (the next run refetches with the new set); an import stops as a failed job saying the sources changed, worded in the locale of the operator who queued it (the job payload carries that locale; English when it is missing or unsupported) and counting only the messages the import created, not duplicates or skipped failures. Rows a guarded write committed before the save stay (a conversation record, its activity time or contact link); narrowing does not remove stored data. A guarded flush with nothing pending is skipped, so a retry of a message accepted before a change reaches compose, whose idempotent replay returns that message, and the hub records then complete it. A channel that became inactive (paused for a rollback, disconnected) counts as stale too, and a channel deleted since the run started stops it the same way. A dead-letter keeps the message content, so it runs the same check in its own transaction: a stale run writes none, and a check that fails for another reason (a lock timeout) is handled like a transient ingest failure, so the cursor stays and, as for any transient ingest failure, the next tick fetches the same page again without backoff. A history import reads the version before each page, so a stale import fetches nothing more from the removed sources, and the job stores the provider error only in a transaction that also passes the check (the optional `ProgressService.failJobGuarded`, which runs the check first in the transaction of the write): after a change it stores the stop message instead, and when the check cannot run, including a progress service that has no `failJobGuarded` (an older replacement implementation, detected before any provider text is passed), it stores a generic failure without provider text through `failJob`; telemetry gets the error class and code only (this applies to history import; poll and push report their errors to telemetry as before, which is operator infrastructure). If marking the job failed breaks after the check passed and the job is still running, the job gets the generic failure. Poll and push cursor commits and poll error writes also require the version to be unchanged. Before a page, workers read the version without a lock and skip a page that starts after a save. No connection is held across writes: each check runs on the connection of the write it guards. | A check in its own transaction or session (the earlier fence held `FOR SHARE` on a separate connection) leaves a window when that session ends while the ingest still writes on another connection. Running the whole ingest in one transaction would change its error handling (a unique-violation retry inside an outer transaction aborts the batch), its two-transaction compose model and when compose's events fire. A check inside each write transaction closes the window without either cost. |
| D8 | Gmail OR over several labels in `messages.list` | Walk the configured label ids one by one (`labelIds: [id]`), with the label index in the drain and import cursors. No `q` built from label names. The drain index points into the configured order, so a label deleted between ticks is skipped together with its page token; the import cursor freezes its label list, and a label that `messages.list` rejects and `labels.list` no longer returns is skipped with its token. | `labelIds` is AND-ed, so one call cannot express OR. Label ids survive renames and need no search-syntax escaping of names, unlike `label:"…"`. A message in two configured labels is listed twice and deduplicated within the page and by the ingest unique key. |
| D9 | Which IMAP folders are rejected | Special-use `\Sent`, `\Drafts`, `\Trash`, `\Junk`, `\All`; a folder literally named `Sent` (case-insensitive) when no mailbox declares `\Sent`; `\Noselect` / `\NonExistent` mailboxes. | Ingest records every message as inbound (#6330); these folders hold outbound or discarded mail. The literal `Sent` rule matches `pickSentMailbox`, which appends sent mail there on servers without SPECIAL-USE. |
| D10 | Which Gmail labels are selectable | `INBOX` and user labels. `SENT`, `DRAFT`, `SPAM`, `TRASH`, `CHAT` are rejected as not inbound; other system labels (`UNREAD`, `STARRED`, `IMPORTANT`, `CATEGORY_*`) are rejected as unsupported. | System state labels are not sources a user files mail into, and they would mix in mail the user did not choose. |
| D11 | Gmail user's own replies in a labelled thread | When the setting is present, a message whose `labelIds` contain `SENT` or `DRAFT` is skipped unless it also carries `INBOX` and `INBOX` is configured; a message carrying `SPAM` or `TRASH` is always skipped, even with a selected label. The rule runs on the `messages.get` labels before anything is persisted. | Labelling a conversation in Gmail labels its sent replies and drafts too; ingest would record them as inbound. |
| D12 | Where an added IMAP folder starts | The save reads `STATUS (UIDVALIDITY UIDNEXT)` for each added folder outside the lock and writes that start into the cursor under the lock. A folder without a captured start bootstraps "from now" on the next poll. | Mail filed into the folder between save and next poll is not skipped. Mail already in the folder comes in only through history import, as at connect time. |
| D13 | Folder or label that disappears | The adapter reports it in an additive `HistoryPage.sourceIssues`; the other sources keep syncing. The hub keeps `status` as is and writes `last_error = 'inbound_source_unavailable:<json ids>'`, cleared on the next clean poll. The sources route marks the entry `missing`. Gmail drops missing labels before every history read, fallback walk (which keeps its index into the configured order and skips a missing label with its page token) and watch registration (a watch with no existing label fails as `pushStatus: 'failed'`, `no_inbound_labels`). | Flipping `status` to `error` would gate outbound delivery and other `connected`-only paths for a problem that affects one source. The stable prefix lets the UI show a translated, actionable message. |
| D14 | Gmail push when the setting changes | After the save commits, a channel with `pushStatus = 'active'` re-registers the watch with the new labels, keeping the sync cursor (`historyId`) untouched. Every registration (this one and renewal) **converges on the newest setting**: after the provider call it compares the channel's `inbound_sources_updated_at` under the row lock with the version it registered, and when a newer save committed meanwhile it registers again with the current labels (at most 3 attempts). When the budget runs out with the version still moving, the push keys are stored with `pushReconcilePending = true` (a push-owned key, kept across poll commits) and a reconciliation job for that channel is queued on the renewal queue (60 s delay). The renewal worker re-registers every marked channel, and the channel named by a reconciliation job, regardless of its expiry and keeping the sync cursor; a registration that matches the newest version clears the marker. A failure Gmail reports shows as the existing `pushStatus: 'failed'`; a re-register after a save that throws before Gmail answers, and a retry (attempt 2 or 3) that throws, also mark the channel and queue reconciliation; a channel whose status is not `connected` is not re-registered at save time but marked and reported as `pushStatus: 'deferred'`. An automatic registration (after a save, or a reconciliation) that finds push turned off under the lock stops the watch it just created instead of reactivating push. A tenant-wide channel (`organization_id IS NULL`) is not re-registered automatically (renewal skips such channels too) and keeps its previous labels until push is re-registered; no shared email channel can be connected yet (#4866). | Gmail keeps one watch per mailbox, so the call that finishes last wins; two overlapping saves, or a save and a renewal, could otherwise leave the older label set active. Moving `historyId` to the watch value could step over history not yet synced. |
| D15 | IMAP import with several folders | Search each configured folder (SINCE + FROM chunks), newest first within a folder, folders in configured order, truncated to `maxMessages`. The cursor carries the folder list with each folder's UIDVALIDITY. Every search and every page fetch passes that UIDVALIDITY (when known) to the client, which compares it with the mailbox it selected; a missing value on either side is treated as unknown, not as a change. A folder whose epoch changed (between STATUS and SELECT or between pages) is skipped and its remaining UIDs are dropped from the cursor, so such an import can complete with fewer messages than its candidate total. A folder that cannot be read (its STATUS or search fails when the import starts, or its STATUS fails on a later page) is dropped the same way and reported in an additive `ImportHistoryPage.sourceIssues` (no provider text); the import then imports the other folders and ends as a failed job naming the skipped folders. The poll fetch does the same, keeps the folder cursor (the next STATUS restarts it) and reports the folder in `sourceIssues` meanwhile. | Keeps one SEARCH pass like today. UIDs are not comparable across folders, so a global newest-first order is not available without fetching. |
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
4. `withLockedChannel`: optimistic-lock check (D5); the selection under the lock must equal the one validated in step 2, otherwise 409 `inbound_sources_changed` (so every added source has the start captured in step 3, D12); `applyInboundSourcesChange` on the current state; write `inbound_sources` and `inbound_sources_updated_at = max(now, previous + 1 ms)` (strictly increasing, so two saves never share a version). Before the row lock the change checks the rollback freeze (503 `inbound_sources_frozen` while an operator holds it) and takes the channel's exclusive fence lock (D7). From this commit on, every ingest write started from the previous setting fails its check. A database lock timeout while waiting for ingest writes answers 503 `channel_busy`.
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
  P -->|ingest with expectedInboundSourcesVersion| IN[ingest-inbound-message]
  G -->|same| IN
  I -->|same| IN
  IN -->|check inside each write transaction, compose via composeTransactionGuard| DB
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

`null` restores the default. 200 `{ channelId, inboundSources, version, unchanged, pushStatus?: 'active' | 'failed' | 'deferred', issues? }` (`unchanged: true` when the selection holds the same entries as the stored one, in any order; the stored order is kept; `issues` lists added sources whose start could not be captured). Errors: 400 invalid id or unsupported provider (`code: 'inbound_sources_unsupported'`), 401, 404 not found or not manageable, 409 optimistic-lock conflict (standard body), 409 `channel_not_connected`, 409 `inbound_sources_changed` (another save changed the selection between validation and the row lock; reload and retry), 422 validation (`fieldErrors` keyed `inboundSources` or `inboundSources.<index>` with translated messages, plus `codes` per entry: `empty`, `too_many`, `invalid_entry` for body validation; `unknown_source`, `not_inbound`, `not_selectable`, `unsupported` against the provider's list), 429 rate limited, 502 provider unavailable, 503 `channel_busy` (the channel locks could not be taken within the database lock timeout while ingest writes hold them) or `inbound_sources_frozen` (an operator holds the rollback freeze).

### `GET /api/communication_channels/me/channels`

Each row gains `inboundSources: string[] | null`, `inboundSourcesVersion: string | null` and `supportsInboundSources: boolean`. Additive response fields.

### ACL and events

- Feature `communication_channels.channel.inbound_sources.manage` (§10 new id), granted to `superadmin` and `admin` in `defaultRoleFeatures`; existing tenants via `yarn mercato auth sync-role-acls`.
- Event `communication_channels.channel.inbound_sources_changed` (§5 new id, category `lifecycle`, like `channel.visibility_changed`; payload carries ids and counts only).

## UI/UX

Shared channels: the setting is API-only for now (`GET` / `PUT /channels/{id}/inbound-sources` with `channel.inbound_sources.manage`); the admin channel list shows push channels only and no shared email channel can be connected from the UI yet (#4866), so the dialog lives on the profile page.

Profile → Communication channels: a row action "Inbound folders" (IMAP) / "Inbound labels" (Gmail), shown when `supportsInboundSources`. The dialog loads `GET inbound-sources`, lists selectable sources as checkboxes (INBOX first), shows unselectable ones disabled with the reason, shows configured entries that no longer exist as "missing" with a remove option, and explains that mail already in a newly selected source comes in through "Import history". Save uses `useGuardedMutation` with the version header; a 409 is surfaced with `surfaceRecordConflict`. `Cmd/Ctrl+Enter` saves and `Escape` closes. The channel row shows a translated warning when `lastError` starts with `inbound_source_unavailable:`. All strings are in every locale file.

## Configuration

- With the opt-in `DB_LOCK_TIMEOUT_MS`, a save that cannot get the channel locks in time answers 503 `channel_busy`, and an ingest write that cannot get its check lock fails like any transient database error (a poll keeps the cursor and retries with backoff, a push sync job is retried by the queue, an import job fails with the error).
- `RATE_LIMIT_COMMUNICATION_CHANNELS_INBOUND_SOURCES_{POINTS,DURATION,BLOCK_DURATION}`: route rate limit (default 30 per 60 s).
- `OM_CHANNEL_IMAP_HARD_CAP_PER_POLL` bounds the whole tick across folders.

## Alternatives Considered

- Marker key in `channel_state` for D7: works, but every adapter must carry it forward, and default channels would gain a key. Rejected for the column check.
- Gmail `q` with `label:"name" OR …`: one call per page, but depends on label names and search escaping and breaks on rename mid-drain. Rejected (D8).
- Host-worker cursor store (#10370): solves a different problem (wider sync for hosts) and cannot narrow the poller.
- Per-folder rows in a new table: unnecessary while the cursor is written only by `fetchHistory` under the channel lock.

## Migration & Backward Compatibility

- §2 types: only optional fields and optional methods; `ChannelCapabilities.inboundSources` optional; the shared `ComposeTransactionGuard` type and the optional `expectedInboundSourcesVersion` ingest input are additions.
- §2/§3: `ProgressService` gains an optional method `failJobGuarded(jobId, input, ctx, transactionGuard)`; `failJob` keeps its three-parameter signature. A fourth parameter on `failJob` was rejected: an existing three-parameter replacement implementation would accept the call and silently drop the guard, storing provider text without the check. The optional method is detectable, so the import worker checks `typeof progressService.failJobGuarded === 'function'` and, when it is absent, stores the generic failure without provider text. Existing callers and implementations keep working, as `apps/docs/docs/framework/progress/overview.mdx` and the progress module guide state. A replacement built by spreading the default service and overriding only `failJob` inherits the default `failJobGuarded`, so guarded import failures skip that override's side effects (the stored data stays correct); `UPGRADE_NOTES.md` tells such replacements to provide their own `failJobGuarded` or leave it out.
- §5 events: one new event id.
- §7 routes: one new route path; `me/channels` gains fields only.
- §8 database: two nullable columns, additive migration.
- §10 ACL: one new feature id.
- A channel with `inbound_sources IS NULL` makes the same provider calls with the same parameters and writes the same cursor shape as before.
- Accepted runtime change for every polled, push or import channel, default channels included (any channel can be narrowed while a run is in flight): each guarded ingest write transaction runs two extra statements (a shared advisory lock and a `FOR SHARE` read of the channel row), and the worker reads the version once per page. No extra connection is held. Callers of `communication_channels.message.ingest_inbound` that pass no expected version, and compose callers without the hook, behave as before. Unit tests pin the default request parameters and cursor keys for both adapters.
- Downgrade: old code ignores the columns and the `folders` map (passthrough) and reads **INBOX again**. For a channel configured to read only, say, `Offers`, that would silently resume collecting personal mail, so a rollback follows the procedure below.

### Rollback procedure

Run before deploying a version without this feature, and before running any down migration (the down migration drops `inbound_sources`, which step 1 reads). The old version reads INBOX for every channel, so the procedure pauses the active channels whose selection excludes INBOX (the old version would read mail the owner chose to keep out); channels whose selection includes INBOX only lose coverage of their other sources and stay active. Poll, push sync and history import all skip inactive channels, and ingest refuses an inactive channel in the old version too. Every selection is kept, whatever the channel's state, so the round trip loses none.

0. **Freeze changes** in a dedicated `psql` session that stays open until step 5 (and again in step 6): `SELECT pg_advisory_lock(hashtextextended('communication_channels:inbound_sources:writes', 0));`. It returns once every change already in flight has committed; while it is held, `PUT inbound-sources` answers 503 `inbound_sources_frozen` instead of changing anything, so no narrowing can land between the backup and the switch. Use a direct database connection (not a transaction-mode pooler, which would drop the session lock) and keep the session open (no `idle_session_timeout`). Before steps 4 and 5, check from another session that the freeze still holds: `BEGIN; SELECT pg_try_advisory_xact_lock_shared(hashtextextended('communication_channels:inbound_sources:writes', 0)); ROLLBACK;` must return `false`.
1. **Back up every selection** (active or not, deleted or not, with or without INBOX; a delete can be undone): `CREATE TABLE communication_channels_inbound_sources_backup AS SELECT id, tenant_id, organization_id, user_id, provider_key, is_active, inbound_sources, inbound_sources_updated_at, false AS paused_by_rollback FROM communication_channels WHERE inbound_sources IS NOT NULL;`
2. **Gate reactivation, pause and record the paused subset**, in one transaction (`BEGIN; … COMMIT;`). The gate keeps every channel whose selection excludes INBOX (active, already inactive or deleted) from becoming active again until its selection is restored or its owner accepts INBOX ingestion, whatever version of the application writes the row, because it lives in the database and needs no application code:
   - Gate table: `CREATE TABLE communication_channels_inbound_sources_gate AS SELECT c.id, c.tenant_id, c.organization_id, c.user_id, c.provider_key, c.external_identifier, (c.deleted_at IS NULL) AS match_mailbox FROM communication_channels c JOIN communication_channels_inbound_sources_backup b ON b.id = c.id WHERE NOT (b.inbound_sources @> '["INBOX"]'::jsonb);` A channel deleted before the rollback is gated by its id only (undoing its delete), so a channel its owner connected for the same mailbox afterwards, which reads INBOX on both versions, is not stopped.
   - Gate trigger: `CREATE FUNCTION communication_channels_inbound_sources_gate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.is_active AND EXISTS (SELECT 1 FROM communication_channels_inbound_sources_gate g WHERE g.id = NEW.id OR (g.match_mailbox AND g.external_identifier IS NOT NULL AND g.tenant_id = NEW.tenant_id AND g.organization_id IS NOT DISTINCT FROM NEW.organization_id AND g.user_id IS NOT DISTINCT FROM NEW.user_id AND g.provider_key = NEW.provider_key AND g.external_identifier = NEW.external_identifier)) THEN NEW.is_active := false; NEW.last_error := 'inbound_sources_paused_for_rollback'; END IF; RETURN NEW; END $$; CREATE TRIGGER communication_channels_inbound_sources_gate BEFORE INSERT OR UPDATE OF is_active ON communication_channels FOR EACH ROW EXECUTE FUNCTION communication_channels_inbound_sources_gate();` A write that would activate a gated channel is stored inactive with the pause marker: a reconnect, which heals the existing row by its mailbox and sets `is_active = true`; an admin reactivation; a reconnect after the channel was deleted during the rollback, which inserts a new row for the same mailbox (`tenant_id`, `organization_id`, `user_id`, `provider_key`, `external_identifier`). The reconnect still stores the new credentials. The trigger runs with the rights of the role that writes the row, so run the procedure connected as the database role the application uses (it owns the tables it migrates); when you run it as another role, follow the gate table with `GRANT SELECT ON communication_channels_inbound_sources_gate TO <application role>;`, otherwise every connect, reconnect and disconnect fails with a permission error while the gate exists.
   - Pause: `WITH paused AS (UPDATE communication_channels c SET is_active = false, last_error = 'inbound_sources_paused_for_rollback' FROM communication_channels_inbound_sources_backup b WHERE c.id = b.id AND c.is_active = true AND NOT (c.inbound_sources @> '["INBOX"]'::jsonb) RETURNING c.id) UPDATE communication_channels_inbound_sources_backup b SET paused_by_rollback = true FROM paused WHERE b.id = paused.id;` Deleted channels are paused too, so undoing a delete (on either version) brings the channel back paused instead of reading INBOX. Channels that were already inactive are backed up but not marked, so they stay inactive after step 6.
3. **Clean the kept Gmail channels** (selections that include INBOX stay active): remove the fallback keys that belong to a per-label walk, so the old version does not replay a page token from another query: `UPDATE communication_channels SET channel_state = channel_state - 'pendingMessagesPageToken' - 'pendingMessagesLabelIndex' - 'pendingHistoryPageToken' WHERE provider_key = 'gmail' AND inbound_sources IS NOT NULL AND is_active = true;` (`historyId` and `pendingMessagesHistoryIdSnapshot` stay, so the old version restarts the same window with its INBOX calls).
4. **Revert the schema only if needed, from this version, before deploying the older one**: the down migration of this version refuses while any channel still has selected sources; to run it, first clear every selection (all of them are in the backup): `UPDATE communication_channels SET inbound_sources = NULL, inbound_sources_updated_at = NULL WHERE inbound_sources IS NOT NULL;`. Keep the backup table, which the down migration does not touch.
5. **Deploy** the older version, then end the freeze session (`SELECT pg_advisory_unlock(...)` with the same key, or close the session); the old version has no route that changes sources. The paused channels stay paused and also cannot send (outbound requires an active channel); the gate of step 2 keeps them paused when their owners reconnect on the old version, also while the switch is in progress. Gmail watches still deliver notifications, which the push worker skips for inactive channels.
6. **Resume** when re-upgrading to a version with this feature. Take the freeze of step 0 again **before** deploying the newer version, so no owner can save a selection before the restore below. Restore every selection whose columns are both empty (dropped and re-created, or cleared in step 4): `UPDATE communication_channels c SET inbound_sources = b.inbound_sources, inbound_sources_updated_at = greatest(now(), b.inbound_sources_updated_at + interval '1 millisecond') FROM communication_channels_inbound_sources_backup b WHERE c.id = b.id AND c.inbound_sources IS NULL AND c.inbound_sources_updated_at IS NULL;` (deleted channels included; the restored version is newer than any version a run could have started from; a row with a version but no selection is an owner's later choice of INBOX and is kept). Lift the gate for the live channels whose selection is back: `DELETE FROM communication_channels_inbound_sources_gate g USING communication_channels c WHERE c.id = g.id AND c.inbound_sources IS NOT NULL AND (c.deleted_at IS NULL OR NOT g.match_mailbox);` (the entry of a channel deleted during the rollback stays, so a row a reconnect inserted for its mailbox stays held until its owner decides). Then resume exactly the channels step 2 paused: `UPDATE communication_channels c SET is_active = true, last_error = NULL FROM communication_channels_inbound_sources_backup b WHERE c.id = b.id AND b.paused_by_rollback AND c.inbound_sources IS NOT NULL AND c.last_error = 'inbound_sources_paused_for_rollback';` (the `inbound_sources IS NOT NULL` guard and the gate keep a channel whose setting was not restored paused instead of reading INBOX). Gmail channels that stayed active were re-watched by the old version with INBOX only; mark them for reconciliation: `UPDATE communication_channels SET channel_state = channel_state || '{"pushReconcilePending": true}'::jsonb WHERE provider_key = 'gmail' AND inbound_sources IS NOT NULL AND channel_state->>'pushStatus' = 'active' AND deleted_at IS NULL;` Then end the freeze: the channels still held are inactive, and a save on an inactive channel is refused (`channel_not_connected`), so the freeze protects nothing further. Polling resumes from the stored cursors; selected folders without a usable cursor bootstrap from now.
7. **Release the held channels** (no freeze needed; this can take as long as owners need). List what the rollback still holds: `SELECT b.id FROM communication_channels_inbound_sources_backup b JOIN communication_channels c ON c.id = b.id WHERE b.paused_by_rollback AND c.is_active = false UNION SELECT id FROM communication_channels WHERE is_active = false AND last_error = 'inbound_sources_paused_for_rollback' AND deleted_at IS NULL UNION SELECT id FROM communication_channels_inbound_sources_gate;` It returns the channels paused but not resumed (for example a channel whose `last_error` the old version rewrote), the channels the gate stopped (including a row a reconnect inserted for the mailbox of a channel deleted during the rollback) and the gate entries still in place. A gate entry is lifted when its owner accepts INBOX ingestion for that mailbox, or when nothing live is held through it any more (a channel that is still deleted and has no held successor): `DELETE FROM communication_channels_inbound_sources_gate WHERE id = <id>;`, after which the owner reconnects (or narrows the channel again once it is active). When the gate table is empty, remove it: `DROP TRIGGER communication_channels_inbound_sources_gate ON communication_channels; DROP FUNCTION communication_channels_inbound_sources_gate(); DROP TABLE communication_channels_inbound_sources_gate;` and drop the backup table. If the rollback is permanent, tell the owners: their channels stay paused, and a reconnect keeps them paused, until the owner accepts INBOX ingestion; then an operator lifts that channel's gate entry (`DELETE FROM communication_channels_inbound_sources_gate WHERE id = <id>;`), clears the selection if the column still exists (`UPDATE communication_channels SET inbound_sources = NULL, inbound_sources_updated_at = NULL WHERE id = <id>;`), for a Gmail channel removes the per-label walk keys as in step 3 (`UPDATE communication_channels SET channel_state = channel_state - 'pendingMessagesPageToken' - 'pendingMessagesLabelIndex' - 'pendingHistoryPageToken' WHERE id = <id>;`), and the owner reconnects, which reads INBOX again. Remove the trigger, function and gate table once the last entry is lifted. A held channel keeps `status = 'connected'` while it is inactive; the operator tells its owner, since the profile page does not explain the pause marker.
- Out of scope: per-folder host cursors (#4632 / #10370), removing already-ingested mail when the setting narrows, sender admission (#5468 / #10292), shared-mailbox receive-only mode (#4866), channel-ms365 (#5898 can implement the same seams later).

## Risks & Impact Review

| Failure scenario | Severity | Area | Mitigation | Residual risk |
|---|---|---|---|---|
| A poll, push sync or import that started before the setting narrowed ingests messages from a removed source | High | Privacy | Ingest fence (D7): the version check runs inside every write transaction up to the message write, compose's included; the save takes the same lock exclusively. No message, cursor or error from a stale run after the save commits, also when the database ends a session mid-write. | Narrowing does not remove stored mail (out of scope). |
| A save waits for ingest writes | Low | Latency | The save's exclusive advisory lock queues ahead of later writes (FIFO), so it waits only for the write transactions already past their check, each a single conversation, contact or message write. | Other `FOR UPDATE` writers of the row (poll commit, disconnect) wait behind in-flight writes for the same short time. |
| Every guarded write takes `FOR SHARE` on the channel row | Low | Latency | The locks are held only for one short write transaction, and an empty flush takes none. | Writers of the row that take `FOR UPDATE` without the advisory lock (cursor commits, push register, the rollback's updates) wait for a gap between writes of a busy channel; the share locks also write the row's lock state. |
| The database ends a session during an ingest write (timeout, termination, network) | Medium | Privacy | The write and its check share the transaction, so the write rolls back with its lock and the next write checks again; covered against PostgreSQL by terminating the writer's backend while a save waits. | — |
| A small connection pool (`DB_POOL_MAX=1`) | Low | Availability | No connection is held across writes; the check runs on the connection of the write it guards. Covered against PostgreSQL with a one-connection pool. | — |
| Rollback to a version without this feature resumes reading INBOX for narrowed channels | High | Privacy | Documented rollback procedure: freeze changes (a change in flight finishes first, later ones answer 503), back up every selection, gate reactivation of every channel whose selection excludes INBOX with a database trigger, pause the active ones and resume only those after re-upgrading. | Depends on operators following the procedure. Once step 2 has run, a database trigger keeps narrowed channels paused across reconnects on any version until their selection is restored or the owner accepts INBOX ingestion. |
| Overlapping saves or a renewal leave Gmail watching an older label set | Medium | Coverage / privacy | Registration re-checks the setting's version after the provider call and re-registers with the newest labels; when the attempt budget runs out, or a re-register after a save throws, the channel is marked `pushReconcilePending` and the named channel is reconciled by the renewal worker (D14). | Until the reconciliation run (about a minute; if that run fails, for example while the channel is still in `error`, the marker stays and the daily renewal sweep retries), Gmail notifies for the previous labels; history sync still filters by the saved labels, so no wrong mail is ingested, only notification latency for the new labels. |
| A queue job's failure reason keeps a provider error after a change | Low | Privacy | Tenant-visible records (messages, cursors, channel errors, dead-letters, import job errors) are all written under the check. | The queue's own failure reason of a retried poll, push or import job (operator infrastructure, not tenant data) can keep the text of the last provider error. |
| Repeated requests to the sources routes cause provider logins and lockouts | Low | Availability | Rate limit per tenant, user and channel. | Per-process memory fallback when no shared store is configured. |
| Many selected IMAP folders multiply provider logins per poll | Low | Availability | STATUS for all folders shares one connection; only folders with new mail are fetched, each on its own connection, capped by the 20-source limit and the per-tick message cap. | A tick where all 20 folders have new mail logs in up to 21 times; a provider with a tight per-account connection limit may throttle. Fetching several folders on one connection is a possible follow-up. |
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
4.2 Integration tests (below); update `packages/channel-gmail/AGENTS.md` (import scope), `packages/channel-imap/AGENTS.md`, `apps/docs/docs/framework/modules/building-communication-channel-provider.mdx` (the provider seam) and `apps/docs/docs/user-guide/communication-channels.mdx` (the user flow), `.ai/qa/scenarios/TC-CHANNEL-EMAIL-032-gmail-import-history.md` and a new manual scenario `TC-CHANNEL-EMAIL-035-inbound-sources.md`.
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

Provider behaviour (IMAP folders, Gmail labels, SENT/DRAFT rule, cursor reconciliation, push pass-through, default-path parity) needs a live mailbox for end-to-end checks; it is covered by adapter and worker unit tests and by the manual scenario. The ingest fence is covered against a real PostgreSQL (`lib/__tests__/inbound-sources-fence.integration.test.ts`, `OM_PG_INTEGRATION=1`): a save started while a write is paused after its check and before persistence waits until the write commits, and a write that checks after the save writes nothing; a write whose backend is terminated while the save waits loses its write together with its lock, the save then commits, and no stale row appears; writes that check while a save waits queue behind it (no starvation); a channel paused since the run started counts as stale; the check-then-write pattern completes with a one-connection pool (stand-in transactions; the ingest's own `em.begin` / check / flush / commit path and the guarded `failJobGuarded` are covered by unit tests, as is the generic failure stored through a legacy three-parameter `failJob` override without `failJobGuarded`); a dead-letter write paused after its check makes the save wait and none is stored after the save; a loaded, unchanged row shows no pending change, so an empty guarded flush is skipped; the rollback freeze waits for a change in flight and then refuses new ones, with the session-level lock the procedure uses. The migration test runs the same rollback statements: a selection on an inactive channel and a selection that includes INBOX survive backup, down, up and restore with a newer version, a deleted channel's selection is kept and the channel comes back with it when its delete is undone, and only the paused channel is resumed. The same test runs the gate: a reconnect during the downgrade (the connect code healing a paused channel, an update that sets `is_active = true` on a narrowed channel that was already inactive, and a new row for the mailbox of a channel deleted during the rollback) leaves each one paused with the marker, also when written by a separate application role that was granted read access to the gate, a channel connected for the mailbox of a channel deleted before the rollback is not gated, a channel whose selection includes INBOX is not gated, a channel whose selection was not restored stays paused through the resume, an owner's later choice of INBOX (a version without a selection) is not overwritten by the restore, a row a reconnect inserted for the mailbox of a channel deleted during the rollback stays held after the lift, an owner's acceptance (its gate entry deleted) lets it reactivate, and removing the gate leaves no trigger. The full ingest command (command bus, compose and the action log) runs against PostgreSQL only in the ephemeral integration suite; the unit tests cover its transaction calls. Unit tests cover that ingest checks the version inside each write transaction and hands the same check to compose, that compose runs the hook first and writes nothing when it throws, that each worker passes its starting version to every ingest and stops the page without a cursor, error or dead-letter on a stale check (also when a permanent failure follows a change), that a retry with nothing pending reaches compose's idempotent replay, and that a change is refused while frozen; a guard test keeps ingest free of writes and exclusive locks on the channel row. Watch convergence is covered by push-register and renewal-worker unit tests (overlapping save, exhausted budget marks and schedules reconciliation, the reconciliation run registers the newest labels, clears the marker and keeps the cursor).

## Acceptance criteria

- A channel without the setting behaves exactly as today: same API calls, same cursor shape.
- With `Offers` selected, a message only in INBOX is never persisted; a message delivered to, moved into or labelled `Offers` is ingested once.
- The user's own reply in an `Offers`-labelled Gmail conversation is not ingested as inbound.
- A `Message-ID` present in two selected sources is ingested once; two IMAP messages without `Message-ID` in different folders are both ingested.
- Changing the setting re-ingests nothing and skips no mail that arrived in a still-selected source; after the save commits, no poll, push sync or import that started from the previous setting persists another message, cursor or error from a removed source, also when the database ends a session during an ingest.
- Gmail push sync honours the setting; watch registration and renewal converge on the newest saved setting and keep the sync cursor, including after the retry budget is exhausted (reconciliation marker and scheduled retry).
- Unknown and non-inbound sources are rejected; a source that disappears shows in channel health with an actionable message.
- Access follows the D6 matrix within tenant and organization scope; an adapter without the capability rejects the setting; a stale write returns 409 and a background poll does not cause one.
- Threading and outbound-echo dedup keep working for replies in a selected source.
- The rollback procedure freezes changes (a change in flight finishes first, later ones answer 503), backs up every selection (also on inactive and deleted channels and selections that include INBOX), pauses the active channels whose selection excludes INBOX and keeps every channel whose selection excludes INBOX (also inactive and deleted ones) from being reactivated by a reconnect on either version, including a reconnect that overlaps the downgrade, and after re-upgrading restores every selection that no owner changed since, lifts the gate for restored live channels, resumes exactly the channels it paused and ends the freeze, leaving held channels to a later release step; the down migration refuses while any channel still has selected sources.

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
- 2026-11-30 — Third specification review on #11176 and the review on #11177: the fence check moved into each ingest write transaction (compose through `composeTransactionGuard`), so a lost database session cannot be followed by a stale write and no connection is held across writes; the rollback freezes changes with an operator-held advisory lock, backs up every selection and resumes only the channels it paused.
- 2026-11-30 — Ninth independent review: no clean-up delete of a conversation another accepted ingest may use; empty guarded flushes are skipped so a retry completes a message accepted before a change; an inactive channel counts as stale and stale runs write no dead-letter; row-lock contention stated; the rollback requires a direct connection, verifies the freeze and lists paused channels that were not resumed.
- 2026-11-30 — Tenth independent review: dead-letters run the version check in their own transaction; a channel deleted since the run started is stale; the rollback clears selections of deleted channels before the down migration and restores a newer version; the unchecked rows after compose are named; test coverage stated precisely.
- 2026-11-30 — Eleventh independent review: the rollback backs up and pauses deleted channels too (a delete can be undone); a failed dead-letter check keeps the cursor; history import checks the version before each page and stores no provider error from a removed source.
- 2026-11-30 — Twelfth independent review: history import stores its provider error only under the check (guarded `failJob`), a generic failure otherwise; a poll whose dead-letter check cannot run aborts like a transient failure; the rollback resumes deleted channels it paused; the queue's failure reason is named as a residual.
- 2026-11-30 — Thirteenth independent review (no blocker, no major): `failJob` option recorded under §3 and in the progress docs, telemetry gets no provider text, a permanent rollback is resolved by an operator clearing the selection.
- 2026-11-30 — Fourteenth independent review (no blocker, no major; second clean round in a row after the #11177 review): a failure write that breaks after its check falls back to the generic failure; the thread matcher's token bump and the test coverage are described precisely.
- 2026-11-30 — Re-review on #11177: the import stop and failure messages and the completed summary count only created messages (D7; the summary also carries `processedCount`); an IMAP folder that cannot be read during an import is dropped whole and reported, and the job ends failed naming it (D15); a save of the stored entries in another order is a no-op; the dialog shows the server's message and marks rejected entries.
- 2026-11-30 — Re-review on #11177 (round 3): Gmail never ingests a message carrying `SPAM` or `TRASH`, even with a selected label (D11); the per-folder IMAP login cost is listed as a risk.
- 2026-11-30 — Re-review on #11176: the rollback gates reactivation with a database trigger, so a reconnect on either version (also one that overlaps the downgrade, and a new row for a deleted channel's mailbox) keeps every channel whose selection excludes INBOX paused until its selection is restored or its owner accepts INBOX, with acceptance coverage; the guarded failure write is a separate optional `ProgressService.failJobGuarded` that the import worker detects, so an older replacement implementation gets the generic failure instead of silently dropping the check (§2/§3, D7).
- 2026-11-30 — Independent review of that change (no blocker, no major): the procedure runs as the application's database role or grants it read access to the gate table; only channels live at the rollback are gated by mailbox, within their organization; a replacement that overrides `failJob` provides or omits `failJobGuarded`; the gate test reconnects through the connect code and writes as a separate role.
- 2026-11-30 — Second independent review of the rollback gate (no blocker, no major): the freeze is taken before the re-upgrade deploy and ends after the resume, and held channels are released in a separate step 7 without the freeze; the restore keeps an owner's later choice of INBOX; the gate entry of a channel deleted during the rollback stays so a reconnected successor stays held; accepting INBOX after a permanent rollback also clears the Gmail walk keys; held channels show as connected; spread-built `ProgressService` replacements are covered by an upgrade note.
