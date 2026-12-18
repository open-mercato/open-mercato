# Inbox List — Channel-Thread Visibility for Unassigned Conversations

> **Status:** Implemented for owner review. Messages and Communication Channels sign-off remains pending.
> **Issue:** [open-mercato#6106](https://github.com/open-mercato/open-mercato/issues/6106) (follow-up to #5645 / #5535)
> **PR:** [open-mercato#9634](https://github.com/open-mercato/open-mercato/pull/9634), carried forward from [open-mercato#6964](https://github.com/open-mercato/open-mercato/pull/6964)
> **Scope:** OSS — `messages` (`api/route.ts`, `api/unread-count/route.ts`, `api/[id]/{route,read,archive}`, `lib/participantScope.ts`, `lib/channelThreadWidening.ts`, `lib/channelInboxRecipient.ts`) and `communication_channels` (`lib/channel-inbox-predicate.ts`, `data/enrichers.ts`, `di.ts`)

## Access policy proposed for owner review

Channel-only inbox actions save state in `message_channel_inbox_states`. A saved row confers no participant rights, never appears in recipient lists or reply-all audiences and cannot grant search or attachment access. Direct thread reads retain the existing independent authorization rule. A channel-only operator can see their saved status only while eligible for that inbox.

| Change | Proposed behavior for channel-only state | Independent access |
| --- | --- | --- |
| Assignment to another operator | Exclude from Inbox, All, Archived, unread counts, enrichers and recipient actions. | An existing direct thread read rule may still authorize detail. Owners should confirm whether that rule should also change. |
| Mailbox access or effective feature revoked | Deny channel-derived detail, enumeration and actions, including when a cached result exists. | Preserve explicit recipient and sender grants under their existing rules. |
| Eligibility restored | Reapply the same operator's saved status. Keep archived items out of Inbox and deleted items hidden. | Explicit recipient status remains independent. |

### Rollout evidence and outstanding decisions

On 2026-12-17, GitHub reported no deployment records in `open-mercato/open-mercato` for either PR branch or any of the 34 commits on the ancestry path from [the provisional writer](https://github.com/open-mercato/open-mercato/commit/7e7c191d7e42912cb7e1153584797bb06dd42ed0) through [the last head before separation](https://github.com/open-mercato/open-mercato/commit/161aab239ab2f6f006ddb4ab8c228ce4e90fa387), inclusive. [#6964](https://github.com/open-mercato/open-mercato/pull/6964) closed unmerged and [#9634](https://github.com/open-mercato/open-mercato/pull/9634) remained open. **Whether the writer ran anywhere is unknown.** These checks cannot exclude private deployments, previews, cherry-picks or downstream builds. No application data was inspected.

Before rollout, record the following in a restricted deployment review.

1. Have each environment operator confirm deployed builds and dates against release logs and artifact provenance, including previews that shared persistent storage. Record the operator, environment, evidence and conclusion. If exposure is confirmed or cannot be ruled out, review affected tenants separately.
2. Within each tenant and organization, use a read-only check to match candidate recipient rows to scoped inbound channel messages during the exposure window. Compare message and user IDs against independent delivery or explicit addressing records and audit evidence of the original write. A `to` row, a read action or a timestamp alone cannot establish its origin.
3. Record counts, evidence references, reviewer and disposition for confirmed grants, confirmed channel-only writes and unresolved rows. Preserve legitimate grants. Leave ambiguous rows unchanged and escalate them for a documented decision before enabling rollout in that environment. Any corrective data change requires separate authorization. This migration neither deletes nor reclassifies recipients.

**Owner decisions pending.** Both the Messages owner and the Communication Channels owner must record and link their decisions here on independent detail access after reassignment, restoration of saved status when eligibility returns, and treatment of confirmed or ambiguous historical writes. The [review request](https://github.com/open-mercato/open-mercato/pull/9634#pullrequestreview-6386523977) remains open.

## TLDR

**Key Points:**
- An inbound channel message on an **unassigned** conversation has the channel system user as sender and **no** `message_recipients` row. The inbox list (`folder=inbox`, the default) is recipient-only, so such a message can be opened and answered via its direct link (#5645) but never appears in the listing.
- The list gets a second, narrow path expressed **in SQL**: an *inbound* message on an *unassigned* conversation of a channel the caller may work, for a caller who holds `messages.view` and has **no recipient row at all** for it.
- Read state is per operator. The caller's channel state is created lazily on their first open or action; until then the list reports the row as `unread`, so a new customer message is flagged as new.
- The same predicate is shared with the `communication_channels.message-channel` enricher, so channel metadata is shown for exactly the messages the list returns.

**Scope:**
- Hub SQL predicate `buildChannelInboxPredicate` (DI: `communicationChannelsBuildChannelInboxPredicate`) — inbound link + unassigned mapping + channel-owner rule, as correlated `EXISTS` subqueries. No id collection, no cap.
- `resolveChannelInboxPredicate` (messages) — `messages.view` RBAC gate, then the hub predicate bound to the caller's scope; absent hub or denied gate → `null`, nothing widens.
- `channelInboxWideningClause` and `applyMessageParticipantScope` — the single clause every call site uses.
- `ensureChannelInboxRecipient` — creates the caller's channel state on first open / action (read, unread, archive, unarchive, delete).
- Inbox, Archived and All folders, `status=unread` filter and `unread-count` use the clause.

**Concerns:**
- This widens what a whole class of operators can **enumerate**, not just open one record — the issue's stated blast-radius concern. The clause is built so it is never wider than the single-record read rule (§ C).

---

## Overview

#5645 fixed the two single-record guards (`GET /api/messages/{id}`, `POST /api/messages/{id}/reply`) by falling back to channel-thread access when the participant test fails. The list route was deliberately left alone, because widening a listing changes what operators can enumerate. This spec defines that widening and the constraints it must satisfy.

## Problem Statement

`applyMessageParticipantScope` (sender OR non-deleted recipient) and the inbox's recipient join both answer "is this caller a participant?". For a channel-thread message on an unassigned conversation the answer is structurally no for every operator, including a tenant admin. The single-record fallback resolves this per message; the list cannot afford one hub call per row.

## Proposed Solution

### A. Hub predicate: inbound, unassigned, accessible channel

`communication_channels/lib/channel-inbox-predicate.ts` — `buildChannelInboxPredicate(eb, scope, actor)` returns a SQL expression over the outer `messages as m` row:

The inbound link must match the message, the unassigned mapping must match both the message thread and the linked external conversation, and the conversation must belong to the mapped channel. The link, mapping, and conversation must share the caller's tenant and organization.

Thread-wide access follows the published mailbox access rule from #10852. Every mapping in the caller's tenant and organization must resolve to a live mailbox in that organization or a tenant-wide mailbox. Each mailbox must be shared or owned by the caller. A missing, deleted, out-of-scope, or inaccessible mailbox excludes the thread from the channel-derived inbox. Direct sender and genuine recipient grants continue to use the participant rule.

The optional DI service `communicationChannelsBuildChannelInboxPredicate` applies both checks inside the list query, without collecting thread IDs or truncating the result.

### B. Caller gate and resolver

`messages/lib/channelThreadWidening.ts` — `resolveChannelInboxPredicate(container, scope)`:

- Returns `null` unless the caller holds `messages.view` through RBAC (`canUseChannelThreadFallback`, wildcard-aware). The JWT carries no feature claim, so the check is never read from `ctx.auth`.
- Returns `null` when the hub service is not registered or not callable.
- Runs no query itself; it returns a closure that embeds the hub predicate in the caller's query.

### C. Shared clause (never wider than the read rule)

`messages/lib/participantScope.ts` — `channelInboxWideningClause(eb, userId, predicate)`:

```
m.visibility = 'public'
AND m.source_entity_type = 'communication_channels.external_conversation'
AND NOT EXISTS (SELECT 1 FROM message_recipients rx
                WHERE rx.message_id = m.id AND rx.recipient_user_id = :user)   -- no deleted_at filter
AND <hub predicate>
```

- `public` + `external_conversation` source type are exactly what `resolveMessageReadAccess` / `hasChannelThreadReadAccess` require, so the list never shows a subject, preview or address of a message the detail route would answer 403 for.
- The caller must have **no recipient row at all**, deleted or archived included. A row the caller deleted or archived must not resurface through this branch. (The participant join in `applyMessageParticipantScope` keeps its `deleted_at IS NULL` filter, which is why this needs its own `NOT EXISTS`.)
- `applyMessageParticipantScope(query, userId, predicate?)` adds the clause as a third OR branch next to sender and live recipient.

### D. List route

`messages/api/route.ts` `GET`:

- For `folder` `inbox`, `archived` or `all`, resolve the predicate first.
- `inbox`: `(r.message_id IS NOT NULL AND r.deleted_at IS NULL AND r.archived_at IS NULL) OR <widening clause>`, plus `is_draft = false`.
- `all`: `applyMessageParticipantScope(q, userId, predicate)`.
- Eligible channel items use the operator's saved status and read time. Inbox excludes archived and deleted state. Archived requires an archive timestamp. All excludes deleted items. Status filters use the same effective status as the response. Unopened items default to unread.
- The list and unread count bypass the response cache when the channel predicate resolves, so each request checks current sharing and assignment. Requests that only evaluate participant access keep their existing TTL and invalidation tags. The versioned keys keep entries from the previous cache behavior out of those requests, including after a caller loses `messages.view`.

For Archived requests with caching enabled, an indexed lookup checks for an archive timestamp on channel state scoped by tenant, organization and caller. A match bypasses the cache even when the channel grant has been revoked or the archived state was subsequently deleted. When no such state exists, the query reads explicit recipients only and uses the separate `messages:list:archived-participants:v1` namespace. A concurrent first archive cannot write a widened result into the participant cache. The next request sees the new state and checks live eligibility.

### E. Per-operator channel state

`ensureChannelInboxRecipient` checks the same predicate before returning or creating channel state. A concurrent first open uses a unique message/operator constraint and reads back the winning insert. Recipient commands and deletion use the normal guard, audit and event paths. Each command rechecks eligibility. Audit snapshots distinguish channel state so undo revalidates access and targets only the original row. A peek reads existing state without creating it. An eligible first preview reports unread with archive available. A deleted or ineligible row gets no preview default.

It is called:

| Route | When |
|-------|------|
| `GET /api/messages/{id}` | a real open (not `skipMarkRead=1`), after checking for an explicit recipient — the row is created and the existing auto-mark-read marks it read |
| `PUT` / `DELETE /api/messages/{id}/read` | mark read / mark unread, when the caller has no live row |
| `PUT` / `DELETE /api/messages/{id}/archive` | archive / unarchive, same |
| `DELETE /api/messages/{id}` | delete for a non-sender with no live row |

Each operator has independent state. Unread count combines disjoint explicit-recipient and eligible-channel branches in one statement. The channel branch counts only unread or unopened rows with no archive or deletion timestamp.

### F. Enricher

`communication_channels/data/enrichers.ts` (`messageChannelEnricher`): resolves the same predicate from `ctx.container` and passes it to `applyMessageParticipantScope`, so channel metadata follows the list exactly.

## Architecture

```
GET /api/messages?folder=inbox
  └─ resolveChannelInboxPredicate(container, scope)
       ├─ canUseChannelThreadFallback  → RBAC messages.view   (else null)
       └─ communicationChannelsBuildChannelInboxPredicate  (hub, SQL only)
  └─ inbox predicate: recipient branch OR channelInboxWideningClause
  └─ cache bypassed when the predicate resolves

GET /api/messages/{id} · PUT|DELETE …/read · PUT|DELETE …/archive · DELETE /api/messages/{id}
  └─ no live recipient row → ensureChannelInboxRecipient → same clause, single message → insert row

enricher (message-channel)
  └─ same resolver → applyMessageParticipantScope(…, predicate)
```

## Data Models

The new table stores tenant, optional organization, message, operator, status, read/archive/delete timestamps and creation/update timestamps. The Messages privacy handler includes the operator's state in discovery, export and erasure. The GDPR Return projection includes the scoped state and omits the tenant identifier. Reads `messages.thread_id`, `messages.visibility`, `message_recipients`, `channel_thread_mappings`, `communication_channels`.

## API Contracts

`GET /api/messages` — same request and response shapes. Result **membership** changes: for a caller holding `messages.view`, inbound public messages on unassigned conversations of channels they may work, for which they have no recipient row, now appear in `folder=inbox` and `folder=all` with `status: 'unread'`. `status=unread` and `GET /api/messages/unread-count` include them. No field is added, removed or retyped.

`GET /api/messages/{id}` (without `skipMarkRead`), read, archive and delete now save the caller's own channel state for such a message instead of answering 403 / leaving it unread forever.

## Risks & Impact Review

| Risk | Failure scenario | Severity | Mitigation | Residual |
|------|------------------|----------|------------|----------|
| Over-widening enumeration | Operator lists conversations they should not see | High | RBAC `messages.view` gate **and** the hub's channel-owner rule in SQL; inbound + unassigned + public + `external_conversation` only | Medium — by design (shared channel = shared inbox) |
| Own replies / send-as-user in Inbox | The replier (and every colleague) sees the outbound message | High | Inbound `message_channel_links` row required; outbound, send-as-user and internal messages never match | Low |
| Assigned conversations listed | Messages already routed to a colleague show for every operator | High | `channel_thread_mappings.assigned_user_id IS NULL` in the predicate | Low |
| List wider than the read rule | Subject / preview / address shown for a message the detail route 403s | High | Clause requires `visibility = 'public'` **and** `source_entity_type = communication_channels.external_conversation`, the detail route's conditions | Low |
| Deleted / archived row resurfaces | Owner of a personal mailbox deletes a mail, it reappears under All; deleting it returns 403 | Medium | `NOT EXISTS` on `message_recipients` with no `deleted_at` filter — widen only when the caller has no row at all | Low |
| Rows cannot be acted on | Mark read / archive / delete answer 403, the row never leaves the Inbox | High | Caller's channel state created on first open / action (`ensureChannelInboxRecipient`), guarded by the same clause | Low |
| Row reads as already read | New customer message never flagged as new, absent from `unread-count` and `status=unread` | Medium | No-row rows report `unread`; `status=unread` and `unread-count` use the clause | Low |
| Stale list or unread-count cache | A cached result ignores a sharing, assignment or feature change | High | Channel-expanded results bypass the response cache. Participant-only requests use new cache keys. | Low for messages listed only through the channel predicate |
| Tenant scale | Thousands of channel threads | Medium | No id collection and no cap: `EXISTS` semi-joins on indexed columns inside the list query | Low |
| Enricher desync | Channel metadata shown for messages the list hides | High | One clause, one resolver, both call sites | Low |
| Hub missing / failing | Widening silently partial | Low | Absent or non-callable hub service → no predicate → participant rule unchanged | Low |
| `unread-count` cost | The badge poll evaluates channel access for callers with `messages.view` and the hub installed | Low | The recipient and channel branches use one statement and keep their existing filters and indexes. | Low |

**N+1 note:** no per-row queries are introduced. The predicate is a correlated `EXISTS` inside one list query; `ensureChannelInboxRecipient` runs once per single-message request.

## Test Plan

- `communication_channels/lib/__tests__/channel-inbox-predicate.test.ts` — compiles the hub predicate: inbound link, unassigned mapping, channel-owner rule, tenant/organization scope with and without an organization.
- `messages/lib/__tests__/channelThreadWidening.test.ts` — predicate only with `messages.view`; absent RBAC, absent hub, non-callable hub each resolve to `null`; the hub is bound lazily.
- `messages/lib/__tests__/participantScope.test.ts` — `applyMessageParticipantScope` with and without the predicate: third OR branch, `public` + source type, `NOT EXISTS` without a `deleted_at` filter.
- `messages/api/__tests__/list-channel-inbox.test.ts` — compiled list SQL for `inbox`, `all`, `status=unread`; `sent` and `drafts` never widen, `archived` requires eligible archived state; no widening without `messages.view` or without the hub; cache bypass; `unread` status for rows without a recipient row.
- `messages/lib/__tests__/channelInboxRecipient.test.ts`, `messages/api/[id]/**/__tests__`, `messages/api/unread-count/__tests__` — channel state created only for eligible messages, concurrent creation, 403 stays for everything else, unread count includes widened rows.
- `communication_channels/data/__tests__/enrichers.test.ts` — the enricher gates on the same predicate.
- Integration: `communication_channels/__integration__/TC-CHANNEL-INBOX-001.spec.ts` — real `ingest_inbound_message` on a shared channel (`seedConnectedChannel({ shared: true })`): operator with `messages.view` sees the message in `inbox` and `all` flagged unread; operator without `messages.view`, another user's personal mailbox, an internal note, the operator's own reply and a conversation assigned to a colleague are not listed; read / unread / archive / delete work and a deleted message does not return in `all`.

- `messages/api/__tests__/inbox-authorization.pg.test.ts` exercises real detail, read, unread, archive, unarchive and delete handlers, command snapshots and undo with two operators. It checks reassignment, mailbox and feature loss, restoration, and independent explicit recipients after every action.

## Migration & Backward Compatibility

Deploy `Migration20261217054500_messages` before using the updated routes. It creates only the channel state table. Rollback drops saved channel preferences. Existing recipients remain untouched.

Not a contract-shape change: no route, field, event, DB column or DI name is removed or renamed. The change is an **additive visibility rule** for callers holding `messages.view`:

- New DI name `communicationChannelsBuildChannelInboxPredicate` (additive).
- `applyMessageParticipantScope` gains an optional third argument (additive; its type changed from thread ids to a predicate before first release).
- The test-seed `connect-channel` action gains an optional `shared` flag (test-only, additive).
- Listing membership changes for inbound, unassigned, public channel messages. Operators relying on the old "inbox shows only my recipient rows" behavior for these messages will see additional rows. No client change is required.

## Final Compliance Report

- Spec present and updated with the implementation (AGENTS.md specs rule) — ✓
- Permissions remain under review for channel-only state after the first open or action.
- Tenant/organization scoping on every lookup — ✓
- No cross-tenant enumeration: all queries carry `tenantId` and the org scope — ✓
- Integration test for the affected API path — ✓ (`TC-CHANNEL-INBOX-001`)

## Changelog

- 2026-12-17 — Recorded the deployment evidence, its limits and the pre-rollout review of historical recipient grants. Both module owners’ decisions remain pending.

- 2026-12-17 — Restored participant-only archive cache hits for operators with `messages.view`. Added the scoped archive index and PostgreSQL warm-cache transitions alongside the existing `TC-API-MSG-024` invalidation test.

- 2026-12-17 — Separated channel-only state from recipient grants for owner review. Added scoped privacy handling, reversible commands and post-action revocation coverage.

- 2026-12-12 — Recorded the proposed separation of operator state and participant grants. Added PostgreSQL coverage for explicit read state through reassignment, revocation and restoration.

- 2026-11-29 — Aligned channel-derived inbox eligibility with the thread-wide mailbox access rule in #10852. PostgreSQL predicate tests and `TC-CHANNEL-REPLY-003` cover shared and mixed-mailbox threads. The separate review decision on recipient provenance and historical access remains open.

- 2026-10-06 — Initial spec and implementation for #6106: hub list facade, RBAC-gated resolver, shared predicate for the inbox list and the enricher, list-cache bypass when widening applies.
- 2026-11-16 — Carry-forward review: the per-user list cache is kept while the widening applies (the existing integration test pins cache hits and mark-read invalidation), the reassignment route flushes the messages collection tag so assignment changes show immediately, and the lazy recipient insert only swallows the concurrent-first-open unique violation.
- 2026-10-26 — Review pass on #6964: widened predicate narrowed to inbound + unassigned + `external_conversation` and moved to a hub SQL `EXISTS` (no id scan, no cap); per-operator recipient row on first open / action and `unread` status / `status=unread` / `unread-count` for rows without one; the `all` folder widens only when the caller has no recipient row at all (deleted included); unit and integration coverage.
