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
| D6 | Who may change it | Route gated by `communication_channels.connect_user_channel`, authorized by `assertCanManageChannel`: owner-only for a personal channel; a shared (`user_id IS NULL`) channel needs the new feature `communication_channels.channel.inbound_sources.manage`. | Same pattern as `import-history`. Separate from `manage` so admins can delegate it alone. |
| D7 | How does a poll that started from the old set get discarded? | The poll and Gmail push-sync commits also require `inbound_sources_updated_at` to be unchanged under the row lock, next to the existing `sameSyncState` check. | Cleaner than a marker key in `channel_state`: adapters need not carry it forward and the cursor shape stays unchanged for default channels. |
| D8 | Gmail OR over several labels in `messages.list` | Walk the configured label ids one by one (`labelIds: [id]`), with the label index in the drain and import cursors. No `q` built from label names. | `labelIds` is AND-ed, so one call cannot express OR. Label ids survive renames and need no search-syntax escaping of names, unlike `label:"…"`. A message in two configured labels is listed twice and deduplicated within the page and by the ingest unique key. |
| D9 | Which IMAP folders are rejected | Special-use `\Sent`, `\Drafts`, `\Trash`, `\Junk`, `\All`; a folder literally named `Sent` (case-insensitive) when no mailbox declares `\Sent`; `\Noselect` / `\NonExistent` mailboxes. | Ingest records every message as inbound (#6330); these folders hold outbound or discarded mail. The literal `Sent` rule matches `pickSentMailbox`, which appends sent mail there on servers without SPECIAL-USE. |
| D10 | Which Gmail labels are selectable | `INBOX` and user labels. `SENT`, `DRAFT`, `SPAM`, `TRASH`, `CHAT` are rejected as not inbound; other system labels (`UNREAD`, `STARRED`, `IMPORTANT`, `CATEGORY_*`) are rejected as unsupported. | System state labels are not sources a user files mail into, and they would mix in mail the user did not choose. |
| D11 | Gmail user's own replies in a labelled thread | When the setting is present, a message whose `labelIds` contain `SENT` or `DRAFT` is skipped unless it also carries `INBOX` and `INBOX` is configured. The rule runs on the `messages.get` labels before anything is persisted. | Labelling a conversation in Gmail labels its sent replies and drafts too; ingest would record them as inbound. |
| D12 | Where an added IMAP folder starts | The save reads `STATUS (UIDVALIDITY UIDNEXT)` for each added folder outside the lock and writes that start into the cursor under the lock. A folder without a captured start bootstraps "from now" on the next poll. | Mail filed into the folder between save and next poll is not skipped. Mail already in the folder comes in only through history import, as at connect time. |
| D13 | Folder or label that disappears | The adapter reports it in an additive `HistoryPage.sourceIssues`; the other sources keep syncing. The hub keeps `status` as is and writes `last_error = 'inbound_source_unavailable:<json ids>'`, cleared on the next clean poll. The sources route marks the entry `missing`. | Flipping `status` to `error` would gate outbound delivery and other `connected`-only paths for a problem that affects one source. The stable prefix lets the UI show a translated, actionable message. |
| D14 | Gmail push when the setting changes | After the save commits, a channel with `pushStatus = 'active'` re-registers the watch with the new labels. That re-register keeps the sync cursor (`historyId`) untouched. A failure shows as the existing `pushStatus: 'failed'`. | Without it Gmail would keep notifying for the old labels until renewal. Moving `historyId` to the watch value could step over history not yet synced. |
| D15 | IMAP import with several folders | Search each configured folder (SINCE + FROM chunks), newest first within a folder, folders in configured order, truncated to `maxMessages`. The cursor carries the folder list with each folder's UIDVALIDITY. | Keeps one SEARCH pass like today. UIDs are not comparable across folders, so a global newest-first order is not available without fetching. |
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
- One STATUS round trip for all configured folders; a folder that fails STATUS or SELECT is reported in `sourceIssues` and keeps its cursor; the others continue.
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

1. Auth, body validation, channel lookup in tenant + organization scope, `assertCanManageChannel` (non-owner → 404), capability check, mutation guard.
2. `listInboundSources` from the provider; canonicalize (IMAP `inbox` → `INBOX`), deduplicate, reject unknown (`unknown_source`) and unselectable (`not_inbound`, `not_selectable`, `unsupported`) entries as field errors (422). `['INBOX']` → `null`.
3. `prepareInboundSourcesChange` outside the lock.
4. `withLockedChannel`: optimistic-lock check (D5), `applyInboundSourcesChange` on the current state, write `inbound_sources`, `inbound_sources_updated_at = now()`. A poll that started earlier now fails its commit check (D7).
5. Gmail with `pushStatus = 'active'`: re-register the watch, keeping the sync cursor (D14).
6. Emit `communication_channels.channel.inbound_sources_changed` (audit, no payload content beyond ids and counts).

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
  P -->|commit if sync state and inbound_sources_updated_at unchanged| DB
  G -->|same check| DB
```

## Data Models

`communication_channels` (core, module `communication_channels`):

| Column | Type | Notes |
|---|---|---|
| `inbound_sources` | `jsonb null` | Array of strings; `null` = default (INBOX). |
| `inbound_sources_updated_at` | `timestamptz null` | Version of the setting; does not move on polls. |

Additive migration with both columns nullable and no default; module snapshot updated. No backfill.

Cursor additions (JSON inside `channel_state`, only for channels with the setting): IMAP `folders`, `folderRotation`; Gmail `pendingMessagesLabelIndex`.

## API Contracts

### `GET /api/communication_channels/channels/{id}/inbound-sources`

Guard: `requireAuth`, `requireFeatures: ['communication_channels.connect_user_channel']`, then `assertCanManageChannel(…, 'communication_channels.channel.inbound_sources.manage')`.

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

`supported: false` returns no `available`. A provider failure while listing returns 200 with `available: []` and `providerError: { code }` so the dialog can show the stored setting. Errors: 400 invalid id / no organization scope, 401, 404 not found or not manageable.

### `PUT /api/communication_channels/channels/{id}/inbound-sources`

Same guards. Header `x-om-ext-optimistic-lock-expected-updated-at: <version>` (optional). Body (strict):

```json
{ "inboundSources": ["Offers", "INBOX"] }
```

`null` restores the default. 200 `{ channelId, inboundSources, version, pushStatus? }`. Errors: 400 unsupported provider (`code: 'inbound_sources_unsupported'`), channel not connected (409 `channel_not_connected`), 401, 404, 409 optimistic-lock conflict (standard body), 422 validation (`fieldErrors` keyed `inboundSources` or `inboundSources.<index>`, with `codes` per entry), 502 provider listing failed.

### `GET /api/communication_channels/me/channels`

Each row gains `inboundSources: string[] | null`, `inboundSourcesVersion: string | null` and `supportsInboundSources: boolean`. Additive response fields.

### ACL and events

- Feature `communication_channels.channel.inbound_sources.manage` (§10 new id), granted to `superadmin` and `admin` in `defaultRoleFeatures`; existing tenants via `yarn mercato auth sync-role-acls`.
- Event `communication_channels.channel.inbound_sources_changed` (§5 new id, `excludeFromTriggers` not set, category `custom`).

## UI/UX

Profile → Communication channels: a row action "Inbound folders" (IMAP) / "Inbound labels" (Gmail), shown when `supportsInboundSources`. The dialog loads `GET inbound-sources`, lists selectable sources as checkboxes (INBOX first), shows unselectable ones disabled with the reason, shows configured entries that no longer exist as "missing" with a remove option, and explains that mail already in a newly selected source comes in through "Import history". Save uses `useGuardedMutation` with the version header; a 409 is surfaced with `surfaceRecordConflict`. `Cmd/Ctrl+Enter` saves and `Escape` closes. The channel row shows a translated warning when `lastError` starts with `inbound_source_unavailable:`. All strings are in every locale file.

## Configuration

No new environment variables. `OM_CHANNEL_IMAP_HARD_CAP_PER_POLL` bounds the whole tick across folders.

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
- A channel with `inbound_sources IS NULL` makes the same provider calls with the same parameters and writes the same cursor shape as before. Unit tests pin the default request parameters and cursor keys for both adapters.
- Downgrade: old code ignores the columns and the `folders` map (passthrough), and reads INBOX again. Re-upgrading resumes; folders without a usable entry bootstrap from now.
- Out of scope: per-folder host cursors (#4632 / #10370), removing already-ingested mail when the setting narrows, sender admission (#5468 / #10292), shared-mailbox receive-only mode (#4866), channel-ms365 (#5898 can implement the same seams later).

## Risks & Impact Review

| Failure scenario | Severity | Area | Mitigation | Residual risk |
|---|---|---|---|---|
| A poll in flight when the setting narrows ingests messages from the old set | Medium | Privacy | Its commit is discarded (D7); only messages it already passed to ingest during that one fetch are kept. | A window of one fetch (seconds). Documented; narrowing does not remove stored mail (out of scope). |
| Mail filed into an added IMAP folder between save and next poll is skipped | High | Coverage | Start captured at save from STATUS (D12). | If STATUS fails at save, the folder bootstraps from now at the next poll; the response reports it. |
| Gmail watch re-register moves `historyId` past unsynced history | High | Coverage | Re-register keeps the sync cursor (D14). | The same issue exists for ordinary register/renew today (see "Related bug"). |
| User's own replies in a labelled Gmail thread ingested as inbound | Medium | Data quality | D11 SENT/DRAFT rule before persistence. | A self-addressed message that only carries SENT and the label is skipped; acceptable. |
| A configured folder or label is deleted on the provider | Medium | Coverage | `sourceIssues` → `last_error` prefix, UI warning, other sources keep syncing (D13). | Mail filed into a re-created folder with a new UIDVALIDITY bootstraps from now. |
| IMAP message without Message-ID moved between two configured folders | Low | Duplicates | Folder-qualified fallback key avoids collisions between different messages. | The same message may be ingested twice. |
| Busy folder starves others | Low | Latency | Tick-wide cap with rotating start (D16). | — |
| More Gmail quota use with the setting | Low | Cost | `labels.list` once per poll (1 unit); history without `labelId` returns more records. | — |
| Cross-tenant or cross-user change | High | Security | Tenant + organization scoped lookup, owner-only for personal channels, elevated feature for shared ones, 404 masking. | — |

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
4.2 Integration tests (below); update `packages/channel-gmail/AGENTS.md` (import scope), `packages/channel-imap/AGENTS.md`, `.ai/qa/scenarios/TC-CHANNEL-EMAIL-032-gmail-import-history.md` and a new manual scenario `TC-CHANNEL-EMAIL-035-inbound-sources.md`.
4.3 Full validation gate.

## Integration coverage

| Surface | Cases (TC-CHANNEL-EMAIL-035) |
|---|---|
| `GET /channels/{id}/inbound-sources` | 401 without token; 400 invalid id; 404 for a missing channel and for another user's channel; 200 for an own test-seed channel with `supported`, `available`, `version`. |
| `PUT /channels/{id}/inbound-sources` | 401; 422 for an empty list, more than 20 entries, an unknown entry and a non-inbound entry; 200 for a valid set, then `GET` returns it; `['INBOX']` stores `null`; 409 with a stale version; 200 after an unrelated channel write that moves `updated_at` (poll-style write does not conflict); 404 for another user's channel. |
| `GET /me/channels` | Rows include `inboundSources: null`, `inboundSourcesVersion`, `supportsInboundSources`. |
| Profile UI | The action is visible for a supporting channel; the dialog saves a selection and shows it after reload. |

Provider behaviour (IMAP folders, Gmail labels, SENT/DRAFT rule, cursor reconciliation, push pass-through, default-path parity) needs a live mailbox for end-to-end checks; it is covered by adapter and worker unit tests and by the manual scenario.

## Final Compliance Report

- Additive only (§2, §5, §7, §8, §10); default channels keep calls and cursor shape.
- Tenant and organization scoping on every lookup; owner-only personal channels; elevated feature for shared channels; mutation guard on the write route; optimistic locking with a dedicated version.
- No direct cross-module ORM relations; provider logic stays in provider packages.
- New user-facing strings go through locale files; DS tokens only in the dialog.

## Changelog

- 2026-11-29 — Proposed per-channel inbound sources for IMAP folders and Gmail labels (#11160), with resolved decisions D1–D16.
