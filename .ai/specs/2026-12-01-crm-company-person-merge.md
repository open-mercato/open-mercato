# CRM person and company merge

**Status:** Implemented
**Precedent:** [`2026-11-24-deal-merge.md`](2026-11-24-deal-merge.md) (upstream open-mercato/open-mercato#10680)
**Scope:** manual merge of duplicate CRM persons and companies; automatic duplicate detection is out of scope.

## 📝 TLDR

**Proposed (future behavior).** CRM users who find the same person or the same company entered twice will be able to select both rows on the People or Companies list, compare them side by side, pick a value per field, and merge. Every reference held by `customers` and by 16 other modules moves to the surviving record. The merged record is soft-deleted. Today the only remedy is deleting one record, which orphans its deals, orders, documents, portal account and history. Two flows (persons, companies) share one mechanism: the deal-merge command/page pattern and the `registerEntityMergeParticipant` registry, extended with an additive preflight hook for merge blockers.

## Confirmed readiness decisions

Both findings of the readiness audit are resolved as follows:

- Display full price groups on both sides for each accepted conflict key. The user chooses one entire side, with no default; retain every row from that side, and preserve non-conflicting groups from both records.
- Permanently delete the unselected price group within the same transaction as the merge. Deletion becomes effective only when the whole merge commits; any failure rolls back deletions and every other mutation. No soft-delete column or migration is needed. There is no post-commit deletion job or automatic recovery guarantee.
- Bind the accepted choice to the exact membership and versions of BOTH displayed groups. Added, removed, replaced or changed rows invalidate acceptance and require a refreshed explicit choice. Display all applicability fields (quantity bounds, dates, user/group restrictions) so the user sees the complete consequence.

These decisions supersede the earlier soft-delete proposal.

## Overview

Duplicates come from manual entry, CSV/integration imports and portal sign-ups. Deal merge (open-mercato/open-mercato#10680) provides (`customers.deals.merge`, `/backend/customers/deals/merge`, `@open-mercato/shared/lib/entities/merge-participants`). This spec reuses that design for the two other CRM record types, which are much more widely referenced: persons and companies are both `customer_entities` rows (`kind = 'person' | 'company'`), and 16 other modules store their IDs by value.

Primary user: a sales-operations user or CRM admin responsible for data quality.

**Branch basis.** Implementation is built on top of the deal-merge code from #10680 (`merge-participants.ts`, `commands/deal-merge.ts`, the deal participants), so this change depends on #10680 and must merge after it. Its registry API may change before it lands (see Risks).

## 📝 Problem Statement

- A duplicate person or company splits activities, interactions, deals, orders, quotes, documents, attachments, portal access and time tracking across two records. Reporting double-counts and users miss history.
- Deleting one duplicate leaves FK-by-value references pointing at a deleted record (sales orders, document links, carts, warranty claims, staff time entries, catalog customer prices, group memberships, integration mappings, portal users).
- Some references cannot be merged automatically without risk: two portal accounts for one person, or two external-system mappings to the same integration. These must stop the merge, not be silently resolved.

## 📝 Proposed Solution

### Product contract

- **People list** and **Companies list** (`backend/customers/people/page.tsx`, `backend/customers/companies/page.tsx`) get a host-owned bulk action **Merge** that requires exactly two selected rows (same pattern as `buildDealMergeHref` on the Deals list). Fewer or more → flash error `customers.people.merge.selectExactlyTwo` / `customers.companies.merge.selectExactlyTwo`.
- Comparison pages: `/backend/customers/people/merge?left=<uuid>&right=<uuid>` and `/backend/customers/companies/merge?left=<uuid>&right=<uuid>`.
  - Survivor picker; column headers show display name, created date, owner and a link to each record.
  - Field rows offer **left / right / custom**, with "show only differences" on by default. Owner, lifecycle stage, status, source and dictionary values render as labels, never raw IDs.
  - Person fields: core `customer_entities` fields (display name, primary email, primary phone, owner, status, lifecycle stage, source, description, next interaction) and person profile fields (first/last name, job title, department, primary company, etc.). Company fields: core fields plus company profile fields and `customer_company_billing` fields.
  - Custom fields of `customers:customer_entity` and the kind profile (`customers:customer_person_profile` / `customers:customer_company_profile`): left / right / typed custom value.
  - **Primary address**: addresses of both records are listed; the user picks the survivor's primary address. All addresses move.
  - **Moved references** panel: one row per participant the caller may see, with translated label and source / survivor / overlap counts (deal-merge preview contract).
  - **Blockers** panel: if any participant reports a blocker, the panel lists it with its translated message and the Merge button is disabled.
  - **Confirmations**: a participant may require an explicit checkbox (portal account transfer). Merge stays disabled until every required confirmation is ticked.
  - **Choices**: per-conflict decisions a participant cannot make on its own (catalog customer prices for the same price identity). Each conflict shows every price in both groups side by side and the user picks which complete group to keep; there is no default and Merge stays disabled until every choice is made. Nothing is changed or dropped without the merging user's explicit choice.
  - **Notes**: non-blocking information only.
- Confirmation dialog before submit ("This cannot be undone"). `Cmd/Ctrl+Enter` submits, `Escape` cancels, with the deal-merge rules for nested dialogs/popovers.
- A stale customer version surfaces through `surfaceRecordConflict`; unchanged scalar choices may be retained after refresh. A changed price rejects the whole merge with `merge_prices_changed`: refresh the preview, clear affected price selections and require explicit acceptance of the current prices before resubmission. Never replay a stale price choice automatically.
- If a price conflict requires access the caller lacks, show a generic blocker and reject the entire merge; do not reveal either price, row ID or version.
- Preview does not hold database locks while the user compares records. Locks cover server-side validation and the atomic write only.
- Merge is not undoable. A new action-log entry is written on the survivor; historical audit rows keep the source ID.
- **Merge snapshot note**: a successful merge writes one plain-text note (`customer_interactions` row with `interaction_type = 'note'`, `status = 'done'`, `body_format = 'text'`) on the survivor's timeline, authored by the merging user. Title `customers.merge.note.header` ("Merged from <source name> (<source id>)", request locale, capped at 500 characters). Body lists `field: value (source | previous survivor value)` for every core, profile, billing and custom field whose pre-merge value is non-empty and differs from the final survivor value (equal and empty values skipped), and the records participants hard-deleted (`affectedRecords` with `action: 'deleted'`, e.g. catalog price groups) as entity id, count and IDs only. Addresses, tags and labels are never dropped by merge (all move; duplicates share the same tag/label ID), so they are not listed. The body is capped at 8000 characters and ends with `…` when truncated.

### Non-goals (binding)

- Automatic duplicate detection or suggestions (a separate feature).
- Merging more than two records at once; merging a person with a company.
- Rewriting audit logs, notifications, workflow instance context/input/output JSON or sales document snapshots.
- Undo of a completed merge.
- Merging records in external systems linked via integrations.

### Alternatives considered

| Alternative | Why rejected |
|---|---|
| Prevent duplicates at create time | Does not clean existing duplicates . Can be added independently. |
| `customers` rewrites other modules' tables directly | Violates module isolation; breaks when modules are disabled. Participants own their tables. |
| One generic "record merge" framework for any entity | Not needed now; deals, persons and companies share the registry, which is the generic part. |
| Hard-delete the source | Soft-delete keeps the row for late FK readers and support recovery (same as deal merge). |
| Resolve portal-account / integration conflicts automatically | Wrong pick locks a customer out of the portal or corrupts sync. Blocked instead . |

### Market check

HubSpot and Salesforce merge exactly two (Salesforce: up to three) records with a field picker and a primary record; associations move, and HubSpot blocks merges in some integration-linked cases. Odoo's partner merge wizard moves every FK generically by introspecting the schema, which is not possible here (FK-by-value across modules), so the explicit participant registry is the right equivalent. None of them offer undo after merge; HubSpot keeps the merged record ID as an alias, which we approximate with soft-delete.

## 📝 Architecture

```mermaid
flowchart LR
  List[People / Companies list bulk action] --> Page[merge page]
  Page -->|GET preview| Route[/api/customers/people/merge<br/>/api/customers/companies/merge/]
  Page -->|POST| Route
  Route -->|mutation guards: survivor custom, source delete| Cmd[customers.people.merge / customers.companies.merge]
  Cmd -->|one transaction| Core[(customers tables)]
  Cmd -->|same EntityManager| Reg[merge-participant registry<br/>entityId customers:customer_entity]
  Reg --> P1[sales, documents, attachments, messages, workflows,<br/>staff, cart, catalog, customer_groups, warranty_claims,<br/>communication_channels, translations, customer_accounts, integrations]
  Cmd -->|after commit| FX[CRUD/index effects, reindex survivor, drop source from index,<br/>customers.person.merged / customers.company.merged, audit entry]
```

Existing: list pages, deal-merge route/command/page, registry, reference locks, `customers-deal-merge-effects` worker, deal participants. New: two routes, two commands sharing one `lib/entityMerge.ts`, two pages sharing one form component, 16 `customer_entity` participants, the optional `preflight` hook on the registry.

### Shared mechanism

- One command implementation in `customers/lib/entityMerge.ts`, parameterised by `kind`. Two registered commands (`customers.people.merge`, `customers.companies.merge`) wrap it so ACL, audit labels and events stay kind-specific.
- One page component `components/merge/EntityMergeForm.tsx` with a kind-specific field schema. It reuses the deal-merge value editors and keyboard/conflict helpers where they are not deal-specific, and moves them to `components/merge/` if needed.
- Participants register once with `entityId: 'customers:customer_entity'`, so the same participant serves both flows. A participant that only applies to one kind (portal users by `person_entity_id`, `external_conversations.contact_person_id`) simply matches no rows for the other kind.

### Registry extension (additive)

```ts
export type EntityMergeParticipantFinding = {
  participantId: string
  code: string
  label: string
  params?: Record<string, string | number>
}

export type EntityMergeParticipantPreflight = {
  blockers: EntityMergeParticipantFinding[]
  confirmations: EntityMergeParticipantFinding[]
  choices: EntityMergeParticipantChoice[]
  notes: EntityMergeParticipantFinding[]
}

export type EntityMergeParticipantChoice = EntityMergeParticipantFinding & {
  key: string                       // participant-scoped conflict identity
  left: Array<{ id: string; updatedAt: string; values: Record<string, string | number | null> }>
  right: Array<{ id: string; updatedAt: string; values: Record<string, string | number | null> }>
}

export type EntityMergeParticipantChoiceSelection = {
  side: 'left' | 'right'
  left: Array<{ id: string; updatedAt: string }>
  right: Array<{ id: string; updatedAt: string }>
}

// Optional additions to the existing EntityMergeParticipantInput.
export type EntityMergeParticipantDecisionContext = {
  leftId: string
  rightId: string
  confirmations: string[]
  choices: Record<string, EntityMergeParticipantChoiceSelection>
}

export type EntityMergeParticipant = {
  // existing: id, entityId, previewFeatures?, previewAvailable?, preview?, merge
  preflight?: (input: EntityMergeParticipantInput) => Promise<EntityMergeParticipantPreflight>
}

export async function collectEntityMergePreflight(
  input: EntityMergeParticipantInput,
): Promise<EntityMergeParticipantPreflight>
```

Add optional `decisionContext?: EntityMergeParticipantDecisionContext` to `EntityMergeParticipantInput`; pass the validated context to both `preflight` and `merge`. Existing deal participants remain compatible. Left and right identify the original comparison columns, independently of the survivor picker; the server verifies that `{leftId, rightId}` equals `{survivorId, sourceId}`. Each selected price row must still belong to its declared side and current conflict identity, with exactly the submitted version.

Preflight always runs blocker checks, even for rows the caller cannot see. It must check `callerHasFeatures` before returning price values, IDs or versions. A price conflict the caller cannot access becomes a generic `merge_blocked` finding with no sensitive payload; a missing feature checker fails closed. Counts remain gated by `previewFeatures`. Authorized choice payloads are returned only after this check. POST repeats authorization under the transaction locks, before validating or exposing choices. Deal merge does not register `preflight` and is unaffected.

### Command phases

`withAtomicFlush`, `{ transaction: true }`. Each phase flushes before the next query (deal-merge discipline):

1. **Lock and validate.** Take `lockEntityReferences` advisory locks for both IDs (entity id `customers:customer_entity`, sorted keys), then `PESSIMISTIC_WRITE` row locks on both `customer_entities` rows in id order. Verify same tenant and organization, both live, both of the requested `kind`, and both optimistic-lock tokens. Run `collectEntityMergePreflight`; any blocker → 409 `merge_blocked` with the findings. Any confirmation not present in `confirmations[]` of the request → 422 `merge_confirmation_required`. Re-check price access; any unauthorized conflict → 409 `merge_blocked` without price payloads. Validate price row IDs, ownership and versions against the current locked rows: a changed/deleted/replaced price → 409 `merge_prices_changed`, with no writes. Missing choices for current conflicts → 422 `merge_choice_required`. Validate all selections before writing; never interpret an old left/right choice against a new row or version.
2. **Survivor scalars.** Write the chosen core, profile and (company) billing values. If only the source has a `customer_company_billing` row, re-point it (`entity_id`) instead of copying. If both have one, update the survivor's row and retain the source billing row under its soft-deleted parent for historical integrity; billing has no `deleted_at` column.
3. **customers-internal references** (set-based, constant statement count, `updated_at = now()` on every moved row):
   - `customer_activities.entity_id`, `customer_comments.entity_id`, `customer_todo_links.entity_id`, `customer_addresses.entity_id`. Then set the survivor's primary address to the chosen one and clear `is_primary` on the others.
   - `customer_interactions.entity_id`. Where both records hold a live interaction with the same `external_message_id` (unique `customer_interactions_email_dedupe_uq`), soft-delete the source copy before the move.
   - Interaction `linked_entities` chips of `type: 'person'` / `'company'` that hold the source ID are rewritten to the survivor (case-insensitive match and one `update … from jsonb_to_recordset` statement, as in deal merge). Chips that would duplicate an existing survivor chip are dropped.
   - `customer_person_company_links`, `customer_person_company_roles`, `customer_deal_people`, `customer_deal_companies`, `customer_tag_assignments`, `customer_label_assignments`, `customer_entity_roles`, `customer_email_conversation_shares`: move and dedupe against each table's unique key. When the survivor already holds the key, the source row is deleted (link tables without `deleted_at`) or soft-deleted, and the survivor's row wins. For `customer_deal_people`, `is_primary` is true if either row was primary, and at most one primary per deal remains (`customer_deal_people_primary_uq`). For `customer_entity_roles` the survivor's assignment wins on the same `role_type`.
   - Company merge only: `customer_people.company_entity_id` (person's primary company) is re-pointed from source to survivor.
   - Company merge only: `customer_companies.parent_company_id`. The hierarchy advisory lock (`lockCompanyHierarchy`) is taken first, before the reference locks. Children of the source are re-pointed to the survivor. A survivor whose parent is the source takes the source's parent. The source leaves the hierarchy when it is soft-deleted. Preflight blocks with `hierarchy_cycle` when the source is a further ancestor of the survivor and with `hierarchy_too_deep` when ancestors plus subtree height would exceed `COMPANY_HIERARCHY_MAX_DEPTH`.
   - Company merge only: `customer_company_relationship_types` is a survivor/source/custom field choice (`relationshipType`); the survivor's rows are replaced with the chosen types, the source rows stay with the soft-deleted source.
4. **Custom fields** written through the data engine for both entity ids, so validation and encryption stay authoritative.
5. **Participants.** `merge` of every registered `customers:customer_entity` participant with the transaction EntityManager and validated decision context, set-based writes in chunks of 500 (deal-merge rule). Catalog applies only explicitly accepted current price versions. All locks remain held until transaction commit or rollback.
6. **Soft-delete source**: set `customer_entities.deleted_at`; retain its profile row (`customer_people` / `customer_companies`) as historical data under the deleted parent, since profiles have no `deleted_at` column.

After commit: survivor update + source delete CRUD/index side effects (query index and search drop the source, reindex the survivor). Moved activities/comments/interactions get per-record effects inline when there are 32 or fewer, otherwise through the existing `customers-deal-merge-effects` worker. Its job payload already carries `entityId`/`dealId` per moved record and is reused unchanged. The merge snapshot note is created in phase 6, inside the same transaction (`lib/entityMergeNote.ts` builds `{ title, body }` from `loadCustomerMergePreviews` taken under lock in phase 1 and the final survivor values); it is written through the ORM entity (`CustomerInteraction`), so the tenant encryption subscriber encrypts `title` and `body` like a normal interaction create, and it rolls back with the merge. After commit it gets the normal interaction-create effects (`customers.interaction.created`, `customers:customer_interaction` index). Discarded values never enter the action-log payload, events or logs. Then the action log (`customers.people.merge` / `customers.companies.merge`, resource = survivor, snapshot of source ID, chosen values and participant results) and the best-effort `customers.person.merged` / `customers.company.merged` events. Reference movement and conflict decisions finish in the original transaction; asynchronous effects never re-run merge decisions or resolve prices.

### Concurrency with writers

The existing transaction-scoped reference-lock protocol (`lockLiveEntityReferences` + `scopedLiveRecordCheck`) is shared by merge and **all** writers that create, change, delete or restore a reference to either customer. This covers customers-internal writes and every participant module in the inventory, including commands, CRUD paths, imports/sync, workers, undo and bulk writes. Price create/update/delete/restore paths take the same customer lock, including edits that leave `customer_id` unchanged.

Acquire the complete affected customer lock set in deterministic sorted order before customer or price row locks, hold it through flush and commit, and re-check live records after acquiring it. Reference reassignment locks both the old and new customer IDs. A writer must revalidate ownership if it discovered its lock set before waiting; it must not write under a lock for a customer the row no longer belongs to. Use scoped IDs and shared helpers, never cross-module ORM relationships or customers imports from participant modules.

A writer that commits first is visible to the subsequent merge and its reference is moved. A writer that acquires its lock after the merge sees a soft-deleted source and is rejected with a refreshable error, without a new source reference. Likewise, a price change committed before merge validation invalidates the preview version; once merge holds the locks, compliant price writers cannot change the accepted prices until commit. No locks are held during user interaction.

Build and test a writer inventory alongside the participant inventory. The implementation is not releasable until every supported writer path is covered. A one-shot post-commit sweep is not a correctness mechanism: a transaction could commit after that sweep, and a background worker cannot make a new price choice on the user's behalf.

### Record locks (enterprise)

`record_locks` registers a CRUD mutation guard service (`enterprise/src/modules/record_locks/lib/crudMutationGuardService.ts`). The POST route runs route mutation guards for the survivor (operation `custom` → registry `update`) and the source (`delete`), as deal merge does, so an edit lock held by another user on either record rejects the merge with the guard's status and body. The OSS build has no locks to check. No cross-package import is needed.

## 📝 Data Models

**No new entity, column or migration.** Unselected catalog price groups are permanently deleted atomically with the successful merge, using existing price storage.

### customers-internal (handled by the command)

| Table | Column(s) | Rule |
|---|---|---|
| `customer_entities`, `customer_people` / `customer_companies` | scalars | field choice; source entity soft-deleted, historical profile retained |
| `customer_company_identifiers` | `company_entity_id`, `is_primary` | company merge: move + dedupe per identifier; the row matching the chosen tax ID becomes the primary |
| `customer_company_billing` | `entity_id` (unique) | field choice; re-point or retain source row under deleted parent |
| `customer_activities`, `customer_comments`, `customer_todo_links` | `entity_id` | move |
| `customer_interactions` | `entity_id`, `linked_entities` person/company chips | move; email dedupe on `external_message_id`; chip rewrite |
| `customer_addresses` | `entity_id`, `is_primary` | move; user picks primary. Address IDs are unchanged, so `sales_document_addresses.customer_address_id` stays valid without a rewrite |
| `customer_person_company_links` | `person_entity_id` / `company_entity_id` | move + dedupe (active unique) |
| `customer_person_company_roles` | `person_entity_id` / `company_entity_id` | move + dedupe (`customer_pcr_unique`) |
| `customer_people.company_entity_id` | primary company | company merge: re-point |
| `customer_companies.parent_company_id` | parent / children | company merge: re-point source children to survivor; survivor child of source takes source's parent; cycle and depth blockers |
| `customer_company_relationship_types` | `company_entity_id`, `relationship_type` | company merge: field choice applied to the survivor |
| `customer_deal_people` / `customer_deal_companies` | `person_entity_id` / `company_entity_id` | move + dedupe; ≤1 primary per deal |
| `customer_tag_assignments`, `customer_label_assignments` | `entity_id` | move + dedupe |
| `customer_entity_roles` | `entity_id` | move; survivor wins per `role_type` |
| `customer_email_conversation_shares` | `person_entity_id` | move + dedupe per `owner_user_id` |
| `customer_email_thread_summaries` | `entity_id` | drop the rows of both records in the merge transaction; they are a cache and regenerate on demand. `customer_email_thread_summary_epochs` is keyed by tenant and is neither read nor bumped. `customers.email_thread_summaries.create` takes the shared customer lock and refuses a merged-away record as `stale` |
| custom field values | `customers:customer_entity`, kind profile | field choice via data engine |

### Participants (owned by their modules, `entityId: 'customers:customer_entity'`)

| Participant id | Module | Table.column(s) | Rule | Preflight |
|---|---|---|---|---|
| `sales.customer-documents` | sales | `sales_orders`, `sales_quotes`: `customer_entity_id`, `customer_contact_id`; `sales_quotes.approval_requirement` customer IDs | move IDs only; `customer_snapshot`, `customer_reference` untouched | — |
| `documents.customer-links` | documents | `document_entity_links.customer_entity_id` | move; dedupe per document (`document_entity_links_customer_active_uq`) | — |
| `attachments.customer-records` | attachments | `attachments.record_id` where `entity_id` ∈ {`customers:customer_entity`, `customers:customer_person_profile`, `customers:customer_company_profile`}; `storage_metadata.assignments` | move | — |
| `messages.customer-objects` | messages | `message_objects` (`entity_module = 'customers'`, person/company types) | move; dedupe per message | — |
| `workflows.customer-task-bindings` | workflows | `user_tasks.entity_bindings` (person/company aliases from `task-entity-aliases.ts`) | rewrite; recompute `entity_types` | — |
| `communication_channels.contact-person` | communication_channels | `external_conversations.contact_person_id` | move | — |
| `cart.customer` | cart | `carts.customer_id`, `carts.customer_ids` (JSONB) | move; dedupe IDs | — |
| `staff.customer-refs` | staff | `staff_time_entries`, `staff_time_projects`, `staff_time_reports`, `staff_time_tasks`: `customer_id` | move | — |
| `warranty_claims.customer` | warranty_claims | `warranty_claims`, `warranty_claim_registrations`: `customer_id` | move | — |
| `catalog.customer-prices` | catalog | `catalog_product_variant_prices.customer_id` | move; on conflict (same `variant_id`, `product_id`, `offer_id`, `price_kind_id`, `currency_code`, `min_quantity`, `channel_id`, live) the user chooses per conflict which complete price group to keep (no default); every row in the other group is hard-deleted atomically | choice per conflict |
| `customer_groups.memberships` | customer_groups | `customer_group_memberships.customer_id`, `customer_purchase_approvals.customer_id` | move; dedupe memberships per group (active unique) | **blocker** if the source has a live `customer_credit_accounts` row: its balance and ledger are never moved |
| `translations.entity` | translations | `entity_translations` (`entity_type` = customers entity ids, `entity_id`) | copy locale keys missing on the survivor; delete the source row | — |
| `customer_accounts.portal-users` | customer_accounts | `customer_users`, `customer_user_invitations`: `customer_entity_id`, `person_entity_id` | move when only one record has them | **blocker** if both records have a live portal user or pending invitation; **confirmation** if only the source has one |
| `integrations.external-mappings` | integrations | `sync_external_id_mappings.internal_entity_id` (`internal_entity_type` = customers person/company types) | move | **blocker** if both records have a mapping with the same `integration_id` |
| `assisted_selling.threads` | assisted_selling | `assisted_selling_threads.customer_id` | move | — |
| `calendar_sync.event-links` | calendar_sync | `calendar_sync_event_links.managed_person_ids` (JSONB) | rewrite; dedupe IDs | — |

### Intentionally not moved

`promotions.*.customer_id` (text: portal customer-user id, which keeps its id), `data_sync` runs/cursors/mappings/schedules, `sync_excel_uploads`, `audit_logs`, notifications, business-rules logs, enterprise `agent_orchestrator` runs, enterprise `record_locks` rows, workflow instance JSON, `sales_*.customer_snapshot`, `sales_invoices`/`sales_credit_memos` (no customer ID columns).

### Sensitive data

`customer_entities.display_name`, `primary_email`, `primary_phone`, profile names and addresses are encrypted when tenant encryption is on. The command and route read them through `findWithDecryption`/`findOneWithDecryption`. Comparisons and dedupe of encrypted values run in application code, never in SQL. Dedupe keys used in SQL are IDs and `external_message_id` (not encrypted, already used in a SQL unique index). The audit snapshot stores IDs and the chosen values as the data engine already stores them for customer updates. No plaintext leaves the encryption helpers.

## 📝 API Contracts

### `GET /api/customers/people/merge?left=&right=` / `GET /api/customers/companies/merge?left=&right=`

- Guard: `customers.people.manage` + `customers.people.merge` / `customers.companies.manage` + `customers.companies.merge` (the preview exposes both records side by side, so it needs the same features as the merge; the UI action and page use the same check).
- 200 `{ left, right, participants: EntityMergeParticipantPreview[], preflight: { blockers, confirmations, choices, notes } }`. `left`/`right` are normalized, decrypted previews (core, profile, billing, custom fields, addresses with `isPrimary`, `updatedAt`).
- Out-of-scope, wrong-kind or missing ID → 404, the same body for every case (deal-merge rule).

### `POST /api/customers/people/merge` / `POST /api/customers/companies/merge`

- Guard: `customers.people.merge` / `customers.companies.merge` (new features, see Resolved assumptions).
- Route mutation guards: survivor `custom`→`update`, source `delete`. A guard rewrite that changes `survivorId`/`sourceId` → 422 `guard_retarget_rejected`.
- Body (zod in `data/validators.ts`, `entityMergeSchema` + kind-specific `values`):

```ts
{
  survivorId: string            // uuid
  sourceId: string              // uuid, ≠ survivorId
  survivorUpdatedAt: string
  sourceUpdatedAt: string
  values: Record<string, unknown>        // kind-specific, validated per field
  customFields: Record<string, unknown>
  primaryAddressId: string | null        // must belong to survivor or source
  confirmations: string[]                // finding codes the user ticked
  leftId: string                       // stable comparison column; uuid
  rightId: string                      // stable comparison column; uuid
  choices: Record<string, EntityMergeParticipantChoiceSelection> // all row IDs + versions in both groups and kept side
}
```

- 200 `{ ok: true, survivorId, sourceId, moved: Record<participantId, { moved, deduplicated }> }`.
- 409 standard optimistic-lock body: stale token or record deleted after preview (also for out-of-scope IDs; no ID or scope disclosed).
- 409 `{ error, code: 'merge_blocked', blockers }`: participant blocker, including inaccessible price conflicts; no hidden price data.
- 409 `{ error, code: 'merge_prices_changed' }`: a submitted price row/version is no longer current. No mutation; the UI reloads the authorized preview and requires renewed price acceptance.
- 422 `{ error, code: 'merge_confirmation_required', confirmations }`.
- 422 `{ error, code: 'merge_choice_required', choices }`: a current conflict lacks a valid selection; return choices only when the caller can access them. Stale submitted price versions use `merge_prices_changed` instead.
- 400 `customers.merge.errors.validation_failed` with zod `details` as i18n keys; 500 generic translated, logged and reported via `reportError`.

### Commands, events, ACL

- Commands `customers.people.merge`, `customers.companies.merge`. Not undoable (documented deviation), with an action-log entry.
- Events in `customers/events.ts`: `customers.person.merged`, `customers.company.merged` (`lifecycle`, persistent, `clientBroadcast: true`), payload `{ id, survivorId, sourceId, tenantId, organizationId }`.
- `acl.ts`: `customers.people.merge` (dependsOn `customers.people.manage`), `customers.companies.merge` (dependsOn `customers.companies.manage`). `setup.ts` grants them to the default admin role (`defaultRoleFeatures`); `customers.*` wildcard holders get them automatically.
- Shared: additive `preflight` / `collectEntityMergePreflight` in `@open-mercato/shared/lib/entities/merge-participants`.

## 📝 UI/UX

- Pages under `backend/customers/people/merge/` and `backend/customers/companies/merge/` (`page.meta.ts`: `requireAuth`, `requireFeatures: ['customers.<kind>.merge']`, hidden from nav).
- Layout mirrors the deal merge page: survivor picker, differences toggle, field grid, then **Addresses** (radio for primary), **Moved references** table, **Blockers** (`Alert` destructive variant, one item per finding), **Confirmations** (`Checkbox` + label per finding), **Choices** (left/right radio group per catalog price conflict, no default), **Notes** (`Alert` info).
- Loading/errors: `LoadingMessage` / `ErrorMessage`; submit through `useGuardedMutation(...).runMutation(...)` with `retryLastMutation` in the injection context. On `merge_prices_changed`, explain that prices changed, refresh the preview and clear affected selections; no automatic retry until the user accepts current prices. Switching the survivor never swaps the left/right meaning of a selection.
- Accessibility: radio groups per row with `aria-label` naming field and side; disabled Merge button has `aria-describedby` pointing to the blockers/confirmations/choices list.
- DS: difference highlighting with status tokens, no arbitrary values, lucide icons.
- i18n: `customers.people.merge.*`, `customers.companies.merge.*`, shared `customers.merge.*`; participant labels and finding messages in each owning module's locales (en, pl, de, es, ko). Blocker copy for integrations: "Both records are linked to {integration}. Merge them there or unlink one mapping first."

Prototype: none accepted. The deal merge page is the visual reference.

## 📝 Edge Cases & Failure Scenarios

| Scenario | Behavior |
|---|---|
| Both persons have portal accounts or pending invitations | Blocker; Merge disabled; POST → 409 `merge_blocked` |
| Only the source has a portal account | Confirmation required; after merge the portal user's `person_entity_id`/`customer_entity_id` point at the survivor and the user keeps their login |
| Both records mapped in the same integration | Blocker with integration name |
| Mapped in different integrations | Both mappings move |
| Same email imported on both persons | Source interaction copy soft-deleted, survivor copy kept |
| Same customer price on the same variant | Listed as a required choice; the user keeps the entire left or right group, and the other group is hard-deleted atomically; merge rejected with 422 until every choice is made |
| Company merge where a person is linked to both companies | One link remains; roles deduped by `role_value` |
| Person is primary on a deal on both sides | One `customer_deal_people` row, primary |
| Another user holds an edit lock (enterprise) | Mutation guard rejects; nothing written |
| Record edited after preview | 409 optimistic lock; refresh may preserve unchanged scalar choices, never stale price selections |
| Price edited, deleted or replaced after preview | 409 `merge_prices_changed`; entire transaction rejected; refreshed prices require new explicit selection |
| Caller cannot view a conflicting price or loses access after preview | Whole merge blocked; no price values, IDs or versions disclosed |
| Survivor changed after selecting prices | Left/right stays tied to the original comparison columns; accepted price IDs are unchanged |
| Participant module disabled | Disabled modules can retain rows. Fail closed when complete reference/participant coverage cannot be established; do not assume there are no rows or automatically enable a disabled module |
| Participant throws | Whole transaction rolls back; 500; both records unchanged |
| Sales order created for the source during the merge | Shared transaction lock serializes the writer: if the order commits first, merge moves it; otherwise the live check rejects the write to the deleted source |
| Audit-log undo of an earlier edit on the source after merge | Rejected because the source is soft-deleted (Phase 1 step verifies existing person/company update-undo refuses deleted records, adds the check if missing) |
| Survivor and source in different organizations/tenants | 404/409 identical to missing ID |

## 📝 Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual |
|---|---|---|---|---|
| Registry API changes when upstream #10680 merges (rename, signature, preflight conflicts) | Medium | All 16 participants, both commands | Build on #10680's branch; keep `preflight` additive and optional; propose it upstream on #10680 or a follow-up PR; participants are thin adapters | Rework of participant signatures if upstream diverges |
| A module stores a person/company ID without a participant | High | Data integrity after soft-delete | Reference inventory verified against every `data/entities.ts` (Data Models); unit test asserts the registered participant ids for `customers:customer_entity` match the inventory | Third-party modules and future columns stay outside the merge boundary until they register |
| Writer bypasses the common lock protocol | High | Every customer reference and catalog price writer | Inventory all write entry points; shared transaction locks, live checks and real PostgreSQL race tests; release gate requires full coverage | Third-party or direct SQL writers remain unsafe unless they adopt the documented protocol |
| Wrong survivor / wrong merge | High | All moved data | Side-by-side comparison, confirmation dialog, dedicated `merge` feature, audit entry with source ID and chosen values, encrypted merge snapshot note on the survivor listing discarded values and hard-deleted participant records | No undo; recovery is manual (guided by the snapshot note) or from backup |
| Portal user moved to a different person than intended | High | Portal access | Explicit confirmation; blocked when both have accounts | User confirms the wrong transfer |
| Catalog price conflict drops a price | Medium | Customer-specific pricing | Explicit per-conflict user choice bound to all row IDs/versions and exact group membership; authorization and version checks under shared locks; deletion rolls back if merge fails | User picks the wrong current group; committed deletions have no built-in recovery |
| Long lock time for large records (thousands of interactions) | Medium | Writers on both records | Set-based statements, chunks of 500, deferred per-record effects (existing worker) | Latency grows with row volume, not round trips |
| Preview leaks restricted data | High | GET preview and POST errors | Fail-closed feature gating; inaccessible price conflicts return only a generic blocker, with no price values, IDs or versions; repeat check on POST | A caller learns that a blocking restriction exists |
| Encrypted columns compared in SQL | High | Tenants with encryption | Dedupe only by IDs and non-encrypted keys; decryption helpers in route/command; integration test with encryption on | — |
| Search/index stale after participant `nativeUpdate` | Low | Search hits for participant rows | Same as deal merge; survivor and source index effects run | Participant rows show the old customer in search until reindex |
| Additive shared contract surface | Low | `BACKWARD_COMPATIBILITY.md`: types, events, ACL, routes, commands | Everything new is additive and optional; no existing signature changes | Once released, `preflight` and new event/feature IDs become stable |

## Migration & Backward Compatibility

No database migration. Catalog losing-group prices are hard-deleted as explicitly approved; there is no soft-delete contract. New: two API routes, two commands, two events, two ACL features, two hidden backend pages, optional registry field `preflight` and helper `collectEntityMergePreflight`, optional `CrudHooks.beforePersist`. Existing writer routes/commands retain their public payloads; internal writes now acquire common locks and reject references to deleted customers. No existing event, DI key or widget spot changes; catalog storage remains unchanged. Deal merge behavior is unchanged. UPGRADE_NOTES documents the locking requirement for third-party customer-reference and price writers. Role grants: existing admin roles receive the new features through `setup.ts` on tenant init; existing tenants need the ACL sync documented in `core` → Module Setup (UPGRADE_NOTES entry).

## 📋 Phasing

1. **Shared mechanism + person merge (customers-internal references only)** — development phase only; do not release or expose an incomplete merge route. Withholding default grants is insufficient because wildcard feature holders could still call it. Integration/release waits for Phase 2 coverage.
2. **Participants and safety** — all 16 participants with preflight blockers and version-bound choices, plus the shared transaction lock protocol across all internal and cross-module writers. Only at the end of this phase is `customers.people.merge` granted, so person merge is never released with a known orphaning race.
3. **Company merge** — company-specific fields, billing, `customer_people.company_entity_id`, company page and bulk action, then grant `customers.companies.merge`.

## 📋 Implementation Plan

### Phase 1 — shared mechanism and person merge core

1. Registry: add `preflight`, `EntityMergeParticipantFinding`, `EntityMergeParticipantPreflight`, `collectEntityMergePreflight` (unit tests: no participants, a stub participant returning a blocker, a confirmation, a choice and a note, deal participants unaffected). The route's 409 `merge_blocked` / 422 `merge_confirmation_required` / `merge_choice_required` mapping is unit-tested in step 4 with that stub.
2. `customers/lib/entityMerge.ts`: phases 1–4 and 6 for `kind = 'person'`; reuse of the `customers-deal-merge-effects` job verified against its payload ; flush discipline test, dedupe rules per table, chip rewrite, email dedupe, primary address. Unit tests per table with a mocked EM plus constant-statement-count test (1 vs 250 rows).
3. ACL features (no role grant yet); `customers.people.merge` command with action log and `customers.person.merged` event.
4. `api/people/merge/route.ts` GET/POST: scoping, guards, retarget rejection, 404/409/422 mapping, `reportError`. Unit tests mirror `api/deals/merge/__tests__/route.test.ts`.
5. Merge page + bulk action on the People list; `EntityMergeForm` with field schema, addresses, findings panels, keyboard handling, conflict bar. Component tests.
6. Verify person update/delete undo refuses a soft-deleted record; add the guard if missing (unit test).
7. i18n keys (en, pl, de, es, ko); `yarn generate`, `yarn i18n:check-hardcoded`.

### Phase 2 — participants and safety

1. Per module, `lib/customer-merge-participant.ts` registered in `di.ts`, each with `merge`, `preview` + `previewFeatures` (the module's view feature), and unit tests (scoping, move, dedupe, constant statements, second run moves 0):
   sales, documents, attachments, messages, workflows, communication_channels, cart, staff, warranty_claims, customer_groups, translations.
2. catalog participant with conflict detection and `preflight.choices`; apply each explicit left/right selection and hard-delete only the unselected group inside the merge transaction. Test both selections, immutable left/right mapping, missing choices, stale row/version rejection, price access denial and renewed acceptance after refresh.
3. customer_accounts participant with blocker/confirmation preflight.
4. integrations participant with same-`integration_id` blocker.
5. Inventory test: registered participant ids for `customers:customer_entity` equal the Data Models table.
6. Build an inventory of every customer-reference and catalog-price write path, including CRUD, commands, imports/sync, workers, bulk and undo; adopt deterministic customer lock ordering before row locks.
7. Shared transaction locks + live re-check (`scopedLiveRecordCheck('customer_entities')`) in every inventoried writer, including price edits without customer reassignment; per-writer tests and PostgreSQL race tests in both commit orders. No post-commit participant sweep.
8. `setup.ts` grants `customers.people.merge` to the default admin role; UPGRADE_NOTES entry for the ACL sync.
9. Integration tests `TC-CRM-PERSON-MERGE`, `TC-CRM-ENTITY-MERGE-BLOCKERS`, `TC-CRM-ENTITY-MERGE-RACE`, `TC-CRM-ENTITY-MERGE-ENCRYPTED` (also asserts the action-log snapshot and event payload hold no plaintext of encrypted fields beyond what the data engine already stores for a customer update). The enterprise record-lock test is an out-of-scope follow-up (see the table below).

### Phase 3 — company merge

1. Extend `entityMerge.ts` for `kind = 'company'`: billing, `customer_people.company_entity_id`, link/role dedupe from the company side; unit tests incl. constant statement count (1 vs 250 rows).
2. `customers.companies.merge` command, `customers.company.merged` event, `api/companies/merge/route.ts` with route unit tests.
3. Company merge page + bulk action on the Companies list.
4. `setup.ts` grants `customers.companies.merge` to the default admin role.
5. Integration test `TC-CRM-COMPANY-MERGE`; update this spec's changelog.

## Integration test coverage

All scenarios create and clean up their own fixtures through the API (no seeded data).

| Test | API / UI paths | Scenarios |
|---|---|---|
| `TC-CRM-PERSON-MERGE` | `GET/POST /api/customers/people/merge`, People list bulk action, `/backend/customers/people/merge` | Field choice left/right/custom incl. custom fields; activities, comments, interactions (incl. person chip), addresses with chosen primary, tags, labels, deal links (dedupe + single primary), person–company links; sales order/quote IDs moved and `customer_snapshot` unchanged; document link dedupe; group membership dedupe; translations merged by missing locale; source gone from list/detail APIs and search; stale tokens → 409 with rollback; view-only role → 403 on POST with both records unchanged; cross-org and cross-tenant IDs → same response as missing ID; UI: select two rows → Merge → page loads, differences toggle, submit, redirect to survivor |
| `TC-CRM-COMPANY-MERGE` | `GET/POST /api/customers/companies/merge`, Companies list bulk action, `/backend/customers/companies/merge` | Billing field choice and source billing handling; person primary company re-pointed; person linked to both companies → one link, roles deduped; deal company dedupe; staff time entries/projects/reports moved; carts, warranty claims, external conversations moved |
| `TC-CRM-ENTITY-MERGE-BLOCKERS` | both POST routes, preview `preflight` | Both persons with portal users → 409 `merge_blocked`; only source with portal user → 422 without confirmation, 200 with it, portal user re-pointed; both with mappings in the same integration → 409 with integration name; different integrations → both moved; catalog price conflict → required choice in preview; missing choice → 422 with no writes; changed/deleted/replaced price → 409 `merge_prices_changed` and renewed UI acceptance; inaccessible price conflict → blocked without price payloads; explicit left or right selection preserves every price in the selected group and hard-deletes the other group; transaction failure restores all prices; group additions/removals/changes invalidate acceptance; different minimum quantities remain separate prices; UI has no default and blocks submission until every conflict is resolved |
| `TC-CRM-ENTITY-MERGE-RACE` (PostgreSQL) | both POST merge routes vs inventoried customer-reference and price writers | Writer-first commit is included in merge; merge-first commit makes source-targeted writes fail their live check; price-first update invalidates preview and rolls back the entire merge; merge-held locks block price edits until commit; reversed customer order does not deadlock; cover imports/workers/undo and reference reassignment |
| `TC-CRM-ENTITY-MERGE-ENCRYPTED` | POST person merge with tenant encryption on | Merge with encrypted names/emails; chosen values readable on survivor detail; email-shares dedupe correct |
| `TC-CRM-ENTITY-MERGE` | both POST merge routes | Shared merge scenarios across participants (references moved, soft-deleted source, scoping) |
| `TC-CRM-ENTITY-MERGE-NOTE` | POST person and company merge, v2 survivor activity timelines | Merge snapshot note created in the merge transaction, capped, encrypted, and visible as plain text at desktop and mobile widths |
| `TC-CRM-ENTITY-MERGE-QA-FIXES` | Person and company merge pages and APIs | Survivor direction, portal transfer, company hierarchy, blocker and lock conflicts, identical records, and accessible requirements and validation |
| `TC-LOCK-CRM-entity-merge` (enterprise record_locks) — **out of scope, follow-up** | POST person merge | Edit lock by another user on either record → rejected, nothing written. Not part of this change; the OSS side relies on the existing record-locks mutation guard. |

## Final Compliance Report

| Rule | Status | Evidence |
|---|---|---|
| Tenant/organization scoping | Implemented | Command, routes and every participant filter by tenant + organization; cross-scope cases in `TC-CRM-PERSON-MERGE` and the participant unit tests |
| No cross-module ORM relations | Implemented | Participants use the string entity id `customers:customer_entity` and raw scoped checks; no customers imports; inventory test of registered participant ids |
| Encryption helpers | Implemented | `findWithDecryption` in route/command/participants; no SQL comparison of encrypted columns; `TC-CRM-ENTITY-MERGE-ENCRYPTED` |
| RBAC in `acl.ts`, declarative guards | Implemented | New `customers.<kind>.merge` features; `requireFeatures` in page meta; route guards; route unit tests |
| Mutation guards on custom write routes | Implemented | Survivor `update`, source `delete`; retarget rejected |
| Optimistic locking | Implemented | Both customer tokens and all price group row IDs/versions and membership checked after shared locks; moved rows bump `updated_at` |
| Command pattern / undo | Accepted deviation | Undo is a binding non-goal; audit entry written; dedicated feature + confirmation |
| Side effects after commit | Implemented | CRUD/index effects and events run after commit; all reference movement and price decisions stay inside the merge transaction |
| Merge snapshot note | Implemented, unit-tested | One encrypted `customer_interactions` note on the survivor inside the merge transaction (rollback covered); no discarded values in action log, events or logs (`entity-merge.test.ts`, `entity-merge.note.test.ts`); no migration, entity or ACL feature |
| i18n, no hard-coded strings | Implemented | Keys per module; finding messages are i18n keys |
| Design system | Implemented | Shared primitives, status tokens, no arbitrary values |
| Backward compatibility | Implemented | Additive only (see Migration & Backward Compatibility); fragment `upgrade-notes/unreleased/2026-12-11-crm-person-company-merge.md` |
| Integration tests ship with the feature | Implemented | `TC-CRM-PERSON-MERGE`, `TC-CRM-COMPANY-MERGE`, `TC-CRM-ENTITY-MERGE`, `-NOTE`, `-BLOCKERS`, `-RACE`, `-ENCRYPTED` ship in `customers/__integration__`; the enterprise record-lock test is a documented follow-up |
| Structured logging / error reporting | Implemented | Route catch → `reportError` |

## Resolved assumptions

| # | Question | Default | Rationale | Flag |
|---|---|---|---|---|
| A1 | Split persons and companies into two specs? | One spec, two flows, phased (persons first) | Two separate flows share one mechanism; company merge cannot ship without the shared core | |
| A2 | ACL: reuse `customers.<kind>.manage` (deal precedent) or add a dedicated feature? | New `customers.people.merge` / `customers.companies.merge`, dependent on `.manage`, granted to admin by default | Merge is irreversible and moves portal accounts and sales references the caller may not see; narrower grant is safer and additive | Decided (2026-12-01) |
| A3 | Registry entity id for both flows | `customers:customer_entity` | Both kinds are `customer_entities` rows; same id attachments already use; one participant serves both | |
| A4 | How do participants express blockers/confirmations? | Additive optional `preflight` on the registry | Needed for portal/integration rules; no change for deal participants | |
| A5 | Interaction `linked_entities` person/company chips | Rewrite to survivor | Otherwise chips point at a soft-deleted record; same mechanism as deal chips | |
| A6 | Interactions with the same `external_message_id` on both records | Soft-delete the source copy | Unique index would otherwise fail the merge; it is the same email; soft-delete keeps it recoverable | |
| A7 | Workflow user-task bindings to persons/companies | Move via `workflows.customer-task-bindings` | Deal-merge precedent; task bindings are not "instance data" from the non-goals | |
| A8 | `customer_people.company_entity_id` on company merge | Re-point to survivor | Otherwise people keep a soft-deleted primary company | |
| A9 | Catalog price conflict handling | Conflict = same variant/product/offer/price kind/currency/min quantity/channel, both live. The merging user chooses per conflict which full price group to keep; no default, no silent change | Price changes must never happen without the merging user's knowledge; full conflict key and explicit per-conflict left/right choice accepted | Decided (2026-12-01) |
| A10 | Concurrent cross-module writers | Shared transaction locks + live checks in merge and every customer-reference/price writer; no correctness sweep | Locks serialize writes during save; price versions cover the interval since preview; no background price decisions | Decided (2026-12-01) |
| A11 | Record-lock blocking mechanism | Existing record_locks mutation guard via route mutation guards | Already registered; OSS stays decoupled from enterprise | |
| A12 | Deferred effects worker | Reuse `customers-deal-merge-effects` unchanged | Job is already per moved interaction/activity/comment, not deal-specific | |
| A13 | Billing row when both companies have one | Survivor row updated with chosen values, source billing row retained under deleted parent | Unique per entity; field choice covers the content | |
| A14 | Blocker messages to callers lacking the participant's view feature | Show a generic message, no restricted payload; an inaccessible price conflict blocks the whole merge | User must know why Merge is disabled without seeing prices, IDs or versions | Price-access rule decided (2026-12-01) |

### Findings from the code review of existing references

- Deal merge lands with open-mercato/open-mercato#10680; this spec's implementation is stacked on it and merges after it.
- Sales: `customer_entity_id` / `customer_contact_id` exist on `sales_orders` and `sales_quotes` only; `sales_invoices` and `sales_credit_memos` have no customer ID columns. `customer_address_id` lives on `sales_document_addresses` and needs no rewrite because addresses move with their IDs.
- documents: the column is `document_entity_links.customer_entity_id` (not `documents`), with an active unique index per document, so dedupe is required.
- Additional references: interaction `linked_entities` person/company chips, `customer_people.company_entity_id`, `customer_person_company_roles` (unique per role), the `customer_interactions_email_dedupe_uq` collision, and workflow `user_tasks.entity_bindings`.
- `record_locks` is enterprise-only; blocking comes from its existing mutation guard, not from a customers-side check.
- `staff_time_reports.customer_id` is NOT NULL (move only, never null out).

## Changelog

- 2026-12-01: Initial draft.
- 2026-12-01: A2 confirmed. A9 reworked: catalog price conflicts become explicit per-conflict user choices (new `choices` preflight category, `merge_choice_required` 422); conflict key still open.
- 2026-12-01: A9 decided: full price conflict key and explicit per-conflict left/right choice, without a default. Aligned preview, command validation, UI and planned test coverage; A2 and A9 are resolved.
- 2026-12-01: Readiness audit found missing catalog price soft-delete support and a non-unique price conflict key; implementation blocked pending schema/applicability decisions. Disabled-module coverage now fails closed.
- 2026-12-01: Aligned specification with approved price-version reacceptance, fail-closed price access and shared transaction locks across all writers. Removed post-commit merge sweep; made left/right and participant choice context explicit. Incomplete phase code is not releasable, including for wildcard ACL holders.
- 2026-12-01: Approved full price-group choices and permanent deletion of unselected groups atomically with successful merge. Both readiness decisions resolved; no catalog soft-delete migration. All group membership and versions require validation under lock.
- 2026-12-02: Added the merge snapshot note: one encrypted `customer_comments` note on the survivor, written in the merge transaction, listing discarded field values with their side and participant hard-deleted records; capped at 8000 characters. No migration, entity or ACL change.
- 2026-12-11: Implemented. Person and company merge routes, commands, events, ACL features, participants for all listed modules, shared reference locks in the customer-reference and price writers, and the integration tests listed above. The enterprise record-lock test stays an out-of-scope follow-up. Participants that move rows (sales, customer_accounts) move only live rows, the same set their preview counts. Deleting an integration id mapping takes only the reference lock, so cleanup after a customer deletion does not fail.
- 2026-12-12: Company merge handles the company hierarchy (`parent_company_id`: lock, child re-pointing, `hierarchy_cycle` and `hierarchy_too_deep` blockers) and the `relationshipType` list (`customer_company_relationship_types`) introduced by upstream. No migration.
- 2026-12-15: QA fixes (#12460–#12464, #12466): merge snapshot note now writes a `customer_interactions` (`interactionType: 'note'`, `status: 'done'`, `bodyFormat: 'text'`) row visible on `/backend/customers/{people,companies}-v2/[id]` with consistent `-v2` redirects; `GET` preflight accepts optional `survivorId` and refreshes directionally on survivor switch; `EntityMergePage` separates `optimistic_lock_conflict`/`record_lock_conflict`, `merge_prices_changed`, and `merge_blocked` 409s; identical-record empty state, conditional `requirementsHint`, `aria-describedby` forwarding on submit, and per-field ARIA/focus validation added.
- 2026-12-22: Merged upstream. Company merge also moves `customer_company_identifiers`. Purchase approvals, quote approval requirements, assisted-selling threads and calendar event links move to the survivor. A person merge keeps `do_not_contact` and `do_not_email` when either record has them. No migration.
- 2026-12-22: Merged upstream again. Person and company merges drop the stored email thread summaries of both records, and storing a summary takes the shared customer lock. No migration.
- 2026-12-24: Merged upstream. Customer group membership writes moved from CRUD hooks to commands, so the shared customer locks are now taken in the create, update, delete, undo and redo commands. No migration.
