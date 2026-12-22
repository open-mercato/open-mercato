# Optimistic Locking — Reserved "Version Zero" for Records Created on First Save

**Scope:** OSS. Enterprise sites (`agent_orchestrator`) follow the same contract; their details belong in an enterprise spec under `.ai/specs/enterprise/`.
**Status:** Draft
**Tracking issue:** [#11705](https://github.com/open-mercato/open-mercato/issues/11705)
**Related specs:** `.ai/specs/implemented/2026-05-25-oss-optimistic-locking.md`, `.ai/specs/2026-05-28-optimistic-locking-coverage-completion.md`
**Related:** #11622, #11682 (search fix, `5e1ee4c`), #7078 (customer group terms), #7168, #7270

## TLDR

**Key points:**

- Settings, preference and override records are created by the first save. While no row exists, GET returns `updatedAt: null`. The page then sends no version, and the server skips the check, so a stale first save silently overwrites another admin's first save.
- The fix reserves **"version zero"**: `1970-01-01T00:00:00.000Z` (`new Date(0).toISOString()`). An opted-in page sends it in the existing `x-om-ext-optimistic-lock-expected-updated-at` header while no row exists. If a row has appeared since, its real `updatedAt` does not match, so the server answers the standard 409.
- The token works unchanged through the shared helper, the CRUD guard, `CrudForm` and enterprise `record_locks`. Customer group terms (#7078) and global search (#11682) already use it with local constants.

**Scope:**

- **Shared layer.** One named constant, `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION`, a predicate `isNotYetSavedVersion`, a UI helper `buildUpsertOptimisticLockHeader`, and a helper that turns a unique-key violation into the standard conflict. The two local constants become `@deprecated` aliases. `enforceRecordGoneIsConflict` learns that the token means "expected absent".
- **Rollout.** Pages opt in one at a time. `feature_toggles` overrides goes first; the remaining sites from the issue follow in later phases.
- **Documentation.** The pattern is documented as "reserved version zero" in the docs and in the code-review checklist.

**Out of scope:**

- Changing `buildOptimisticLockHeader(null)`.
- Moving the platform to ETag / `If-Match` / 412.
- The "row deleted by another admin, then a stale save recreates it" case. See Resolved assumptions Q2.

**Concerns:**

- The rollout is opt-in. A new page that forgets the token keeps the silent overwrite, and the checklist rule is the only safeguard.
- The token only protects a page that went stale while open. It does not cover two first saves at the same instant, so every opted-in table also needs a unique key whose violation becomes a 409 (condition f).

## Resolved assumptions (autonomous defaults)

The user decided the token choice and the rollout mode (see Design Decisions); they are not open. The questions below were open after research. They were resolved with the smallest reversible default, and the PR comment lists them for override.

| # | Question | Applied default | Why | Confirm? |
|---|----------|-----------------|-----|----------|
| Q1 | Add a shared helper that turns a unique-key violation into the optimistic-lock 409, or keep translating ad hoc per module? | Add `optimisticLockConflictFromUniqueViolation` to `optimistic-lock-command.ts`; sites call it in their create `catch`. | Today the translations differ: `warranty_claims` and `assisted_selling` each have their own, notifications and customer_groups return a generic `conflict()`, and the rest return 500. Condition f needs one body shape at ~12 sites. Adding the export is purely additive. | reversible |
| Q2 | Should an opted-in site also answer 409 when the row is missing but the client sent a **real** (non-zero) version, meaning someone deleted the row after the page loaded? | No, not in this spec. Each site keeps its current missing-row behaviour for real versions. Only the reserved token gets new semantics. | This is a different race, "deleted, then recreated". It changes existing tests (for example `feature_toggles/api/overrides/__tests__/optimistic-lock.test.ts:71`) and API behaviour for every site. Track it as a follow-up. | reversible |
| Q3 | `planner` date-specific availability has no natural key (many rules per subject/date), so condition f cannot apply literally. What happens to it? | `planner` is **not opted in** by this spec. The server already accepts the token (check inside the transaction, `current` null when there are no rules). Serialising concurrent first saves needs a transaction-scoped advisory lock on (subject, date); that design is a follow-up. | Condition f requires a unique key for every opted-in table. Opting `planner` in without one would ship a site that does not meet it. | reversible |
| Q4 | What do `currentUpdatedAt` / `expectedUpdatedAt` contain in a 409 produced from a unique violation? | `currentUpdatedAt` = the winner's `updatedAt`, re-read after the failed insert on a fresh `EntityManager` fork, outside the failed transaction (the `warranty_claims` pattern, `commands/settings.ts:180`). If it cannot be read, it echoes the expected token. `expectedUpdatedAt` = the token the client sent. | The client keys on `code`. The timestamps are only used for diagnostics and the conflict-bar copy. This matches the existing reference implementation. A unique violation aborts the Postgres transaction, so a re-read inside it fails with `25P02` and would turn the 409 into a 500. | reversible |
| Q5 | Customer group terms and notifications type overrides already turn a unique violation into a 409, but with a non-standard body (`customer_groups.errors.terms_conflict`, generic `conflict()`). Should they be aligned? | Yes, for opted-in first saves in Phase 2. Preserve each existing 409 envelope for legacy requests. Terms already sends the epoch, so changing to the shared constant alone does not opt it in to the new envelope. | Condition f requires the standard body for every opted-in table, and the shared conflict bar only recognises `code: optimistic_lock_conflict`. The compatibility bridge is defined under Migration & Compatibility. | reversible |
| Q6 | The spec bundles a shared contract and about 15 module rollouts. Should it be split? | Keep one umbrella spec with phases; the user asked for this phasing. Each phase, and each module inside Phases 2–3, ships as its own PR. A Phase 3 server fix that grows beyond its row (workflows GET versions, perspectives fallback, data_sync dedupe, sales reorder) may get its own spec when it is picked up. | A fresh-context scope review returned **SPLIT**: sites opt in independently and couple only through the Phase 1 helpers, and Phase 3 holds pre-existing defects. One spec still fits, because the sites share one contract (the API Contracts table and conditions a–h), and per-site PRs already give independent delivery. | reversible |
| Q7 | `data_sync` schedules have no unique key and may already hold duplicate rows. When the unique index is added, which duplicate is kept? | Keep the most recently updated live row per natural key, and soft-delete the others (`deleted_at = now()`) in the same migration before the index is created. | Soft delete keeps the data and stays reversible, and the service already reads only live rows (`deletedAt: null`). | reversible |
| Q8 | Sales quote validity upserts with `onConflictAction: 'ignore'`, which `TC-SALES-8140` relies on (two concurrent first writes without a header both return 200). How do the two paths coexist? | Without a header: keep the current upsert-and-ignore. With the reserved token: plain insert after the check; a unique violation becomes 409. | Condition g keeps the header-less contract, and condition f requires the token path to detect the race. | reversible |

None of these need human confirmation; every default is reversible within its phase.

## Overview

Optimistic locking in Open Mercato is a custom-header protocol. The client echoes the record's `updatedAt` in `x-om-ext-optimistic-lock-expected-updated-at`. The server compares it with the stored `updated_at` and answers `409 { error: 'record_modified', code: 'optimistic_lock_conflict', currentUpdatedAt, expectedUpdatedAt }`. The protocol is strictly additive: no header means no check.

That contract has a gap for **upsert records**: rows that do not exist until the first save, such as module settings, role/user ACLs, feature toggle overrides, sidebar preferences and translations. With no row there is no `updatedAt` to echo back, so the first save is never protected.

> **Market reference.** Most stores with compare-and-set reserve "version 0" to mean "must not exist":
> - Google Cloud Storage: `x-goog-if-generation-match: 0`
> - etcd transactions: `Compare(Version(key), "=", 0)`
> - Consul KV: `?cas=0`
> - git: the zero object id as the expected old value in `update-ref`
>
> We adopt that convention because it fits our timestamp-valued protocol without a new wire format.
>
> HTTP's own answer is `If-None-Match: *` with a 412. We **reject it for now**: our protocol is a custom header, a timestamp and a 409, not ETag / `If-Match` / 412. `If-None-Match: *` is the natural successor if the platform ever moves to ETags.

## Problem Statement

Scenario: admin A and admin B open a settings page while no row exists.

1. B saves; the row is created.
2. A saves from the stale page. A sends no version, because `buildOptimisticLockHeader(null)` returns `{}`.
3. The server skips the check, because `assertOptimisticLock` returns early when `expected` or `current` is null (`packages/shared/src/lib/crud/optimistic-lock-command.ts:116-129`).
4. B's change is lost, and nobody sees a conflict bar.

This was found in QA of #11682 and fixed there for search only. Code research on 2026-12-05 confirmed the same gap at the sites listed in [Affected sites](#affected-sites-confirmed-2026-12-05). It also found three related defects:

- Two servers already answer 409 for "row missing + any version" (`ai_assistant`, `data_sync`). The token would break their first save unless they recognise it.
- Sales quote validity creates the default row **before** checking, so sending the token would give 409 on every first save.
- Most sites turn a concurrent unique-key violation into a 500, or into a 409 that the conflict bar does not recognise.

## Proposed Solution

### Design decisions (decided by the user)

| Decision | Rationale |
|----------|-----------|
| **Token = reserved version zero:** `new Date(0).toISOString()` in the existing header while no row exists. | This is the industry "version 0 means must not exist" pattern (GCS, etcd, Consul, git). It **fails closed** on servers that already check when a row exists: `1970 ≠ real updatedAt`, so they answer 409. A non-date marker would be dropped by `normalizeIsoToken`, turn into `null`, and silently overwrite (**fails open**). The token passes unchanged through the shared helper, the CRUD guard, `CrudForm` (`optimisticLockUpdatedAt`) and enterprise `record_locks` (`recordLockService.resolveExpectedVersion` returns `expectedFromHeader` unchanged, `lib/recordLockService.ts:482-492`). It is already in production in customer group terms (#7078) and search (#11682). |
| **Opt-in per page, gradual rollout.** `buildOptimisticLockHeader(null)` is NOT changed. | About 230 client files call it, including create forms that must not send a version. Changing it globally would make every create form send a token to servers that were never audited for it. |

### Alternatives considered

| Alternative | Why rejected |
|-------------|--------------|
| `If-None-Match: *` / an explicit "expect absent" marker | Clearer semantics, but every shared helper, the CRUD guard and `CrudForm` parse the token as a date, so any non-date value is dropped and the check fails open. Supporting it would mean a protocol change across the shared layer, and the protocol has no ETag / 412 vocabulary. It stays the natural successor if the platform moves to ETags. |
| Make `buildOptimisticLockHeader(null)` send version zero | Breaks create forms and the header-less contract (condition g). The blast radius is about 230 files. |
| Create the row on GET (as `inbox_ops` does) | Every site would write on read, with side effects for undo, audit and events. It does not generalise to user-scoped or optional records such as overrides and translations. |
| Rely on a unique key alone | It only catches two inserts whose windows overlap. A save that starts after the winner commits takes the update path with no version and still overwrites. |

### Required conditions

Each condition is mandatory. A site may opt in only after all the per-site conditions (c, e, f, h, and b when applicable) hold for it.

The two sites that already send the token, customer group terms and search, predate this spec. Condition f is not yet met for them: their unique violation returns a non-standard 409 or a 500. They are brought into compliance in Phase 2 (steps 4–5) and are the first Phase 2 PRs.

- **(a) One named shared constant and helpers.**
  - `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION = '1970-01-01T00:00:00.000Z'` and `isNotYetSavedVersion(expected)`, exported from `@open-mercato/shared/lib/crud/optimistic-lock-headers`.
  - The UI helper `buildUpsertOptimisticLockHeader(updatedAt)`, exported from `@open-mercato/ui/backend/utils/optimisticLock`.
  - `TERMS_NOT_YET_CREATED_LOCK_TOKEN` (customer_groups) and `GLOBAL_SEARCH_NOT_YET_SAVED_VERSION` (search) become `@deprecated` aliases of the constant, following `BACKWARD_COMPATIBILITY.md` → Deprecation Protocol: a JSDoc `@deprecated`, kept for at least one minor version, and listed in `UPGRADE_NOTES.md`.
- **(b) "Missing row + version → 409" servers recognise the token as "expected absent".**
  - `enforceRecordGoneIsConflict` returns without throwing when `isNotYetSavedVersion(expected)`, so the caller continues with its create, or with its own 404 on by-id paths.
  - `ai_assistant` `AiAgentRuntimeOverrideRepository` (`upsertDefault` l.287-292, `clearDefault` l.375) and `data_sync` `sync-schedule-service.ts` (l.160-170) therefore stop answering 409 when the row is indeed absent and the token was sent. A real version against a missing row still answers 409.
- **(c) Check at the mutation boundary.**
  - On an opted-in site, use the same authoritative observation for the version check and the write decision. If the command re-reads the row after a route check, it must enforce the original precondition against its own read before it can update or delete. A reserved-token request may insert on absence, but must never update or delete an existing row. For a reserved-token remove, an absent row is a no-op; a concurrent insert must survive it.
  - Sales `commands/settings.ts:204-217` creates the default row (l.206-209) and only then checks (l.214-217); it MUST be reordered before quote validity opts in.
  - Integrations run the check outside the advisory-lock transaction; the check MUST move inside it.
- **(d) Document as "reserved version zero"**:
  - in `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx`, as a new section "Records created on first save (reserved version zero)";
  - in the code-review checklist `.ai/review-checklist.md` (§ commands/locking items), with a mirror in `packages/create-app/agentic/shared/ai/review-checklist.md`.
- **(e) No real row may carry the epoch as its version.** Before opting in a site, verify two things:
  - The table's `updated_at` column is `NOT NULL`, with no epoch default in migrations, entities or seeds.
  - No serializer for that resource can return epoch as a fallback `updatedAt`.

  Repo-wide audit, 2026-12-05:
  - No migration, entity default or seed sets `updated_at` to epoch.
  - Three fallbacks can expose epoch. `documents/api/route.ts:137` covers a NOT NULL column, so the risk is low. `perspectives/services/perspectiveService.ts:95` is a 409 body for a nullable `updated_at`; see the perspectives row. `workflows/lib/find-definition.ts:108-109` is used by the AI authoring tool and is not sent in the header.
  - The per-site check is repeated in each opt-in PR.
- **(f) A unique key on the natural key, and a unique violation becomes the standard 409.**
  - Each opted-in upsert table needs a unique constraint or index on its natural key: tenant/org scope plus the business key, partial on `deleted_at IS NULL` where the table soft-deletes. It must treat NULL scope columns as equal, through `NULLS NOT DISTINCT` or a `coalesce` expression index.
  - For a reserved-token insert, the create path catches a violation of the expected natural key and throws the standard `CrudHttpError(409, OptimisticLockConflictBody)` through `optimisticLockConflictFromUniqueViolation` (Q1, Q4).
  - The winner is re-read on a fresh `EntityManager` fork, after the failed transaction has ended (Q4). A unique violation aborts the enclosing Postgres transaction, so any query inside it fails with `25P02`. This matters at sites that insert inside a transaction: sales (`em.transactional`), integrations (advisory lock) and ai_assistant (repository transaction).
  - This is required per site and is a test requirement.
  - The table below records which sites already meet it.
- **(g) Clients that send no header keep last-write-wins.**
  - This is a deliberate, documented contract: a request without `x-om-ext-optimistic-lock-expected-updated-at` keeps the endpoint's legacy behavior. Where an endpoint already guarantees last-write-wins for overlapping first saves, preserve its existing atomic upsert or retry the write against the winner after rollback. Never route a header-less request through the new reserved-token conflict mapping.
  - `TC-SALES-8140` (`sales/__integration__/TC-SALES-8140-default-quote-validity.spec.ts:92`) relies on it: two simultaneous header-less first writes both return 200 and exactly one row exists.
  - The contract is stated in this spec's API Contracts section and in the docs.
- **(h) After a successful save, the page sends the real version next time.**
  - Once the first save succeeds, the page replaces the token with the `updatedAt` from the save response before the next save is possible. If the response carries no version, the page keeps saving disabled until its refetch completes.
  - Without this, a second save made before the refetch finishes still sends the token and gets a 409 against the user's own row. `FeatureToggleOverrideCard.tsx:60-63` today refetches only in `onSettled`.
  - This is required per site and is a client test requirement.

## User Stories / Use Cases

- **Admin A**, who opened a settings page before **admin B** saved it for the first time, gets the "Record changed" conflict bar instead of silently overwriting B's first save.
- **Two admins** who save the same not-yet-existing settings at the same instant: one save wins and the other gets the conflict bar. Neither gets a 500, and no duplicate row is created.
- An **API integrator** who sends no lock header keeps today's last-write-wins behaviour, unchanged.
- A **module developer** making a new upsert page uses one helper and one documented checklist item instead of copying a magic date.

## Architecture

```mermaid
flowchart LR
  subgraph Client["Opted-in page (changed)"]
    P[GET → updatedAt or null] --> H["buildUpsertOptimisticLockHeader(updatedAt) (new)"]
  end
  H -->|"header: real updatedAt OR 1970-01-01T00:00:00.000Z"| S
  subgraph Server["Site handler (per-site changes)"]
    S[load row by natural key] --> E{row exists?}
    E -- yes --> C["assertOptimisticLock / guards (existing): 1970 ≠ real → 409"]
    E -- no --> G["isNotYetSavedVersion (new) → proceed; enforceRecordGoneIsConflict ignores token (changed)"]
    C --> U[update]
    G --> I[insert]
    I -- "unique violation" --> X["optimisticLockConflictFromUniqueViolation (new) → 409"]
  end
```

The client always sends a version on an opted-in page. The server either compares it with a real row or treats it as "expect absent". The unique key is the backstop for two inserts racing at the same moment.

### Shared API (new, additive)

```ts
// @open-mercato/shared/lib/crud/optimistic-lock-headers
export const OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION = '1970-01-01T00:00:00.000Z'
export function isNotYetSavedVersion(expected: string | Date | null | undefined): boolean
// true only when expected normalizes (Date.parse → toISOString) to the constant

// @open-mercato/shared/lib/crud/optimistic-lock-command
export function optimisticLockConflictFromUniqueViolation(
  error: unknown,
  input: { expected: string | Date | null | undefined; current?: string | Date | null; constraintName?: string },
): CrudHttpError | null
// returns the standard 409 when isUniqueViolation(error) and, if constraintName is given,
// getUniqueViolationConstraint(error) === constraintName; null otherwise (caller rethrows)

// @open-mercato/ui/backend/utils/optimisticLock
export function buildUpsertOptimisticLockHeader(updatedAt: string | null | undefined): Record<string, string>
// = buildOptimisticLockHeader(non-blank updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION)
```

- `isNotYetSavedVersion` lives in the headers module, which has no runtime imports today. It reuses the same normalisation as `normalizeIsoToken` (inline `Date.parse`), so `optimistic-lock-headers` gains no import cycle.
- `CrudForm` pages need no new helper. They pass `optimisticLockUpdatedAt={record?.updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION}`, exactly as customer group terms already does (`CustomerGroupTermsSection.tsx:407`).

### Changed shared behaviour

- `enforceRecordGoneIsConflict` now returns early when `isNotYetSavedVersion(expected)`. Every other path is unchanged. Callers on by-id "record deleted" paths still throw their own 404 afterwards. A client never sends version zero to a by-id record, because its `updatedAt` is always real.
- The change reaches every caller of the helper, about 25 on `cd4e63f1f0`: customers (pipelines, pipeline stages, interactions, person-company links), `ledger` fiscal periods, `promotions` rule tree, `staff` job histories, `checkout` templates, `documents` content, `planner` weekly availability, `perspectives`, `data_sync`, `ai_assistant`, enterprise `agent_orchestrator` (dispose, corrections, grants), the shared form-sections layer (`mutation-facade.ts:583`, `extension-sinks.ts:327`, `compiled-table-store.ts:93`) and the create-app template (`example/commands/todos.ts:725`). For the by-id callers the token falls through to their own 404. `compiled-table-store.ts:93` runs in undo with a version from the stored snapshot, which is never the token. `extension-sinks.ts:327` falls through to `persist`, i.e. a create; that is the intended not-yet-saved behaviour for extension sinks.

### Commands & events

No new commands or events. Each site keeps its existing command: undo, audit and side effects are unchanged. The new check runs before the command's create, inside the same transaction where the site has one.

## Data Models

No new entities. Per-site schema work is additive, unique indexes only:

| Site | Table | Unique index to add |
|------|-------|---------------------|
| data_sync | `sync_schedules` | `(integration_id, entity_type, direction, organization_id, tenant_id) WHERE deleted_at IS NULL`, after the soft-delete dedupe (Q7) |
| integrations credentials | `integration_credentials` | org-level key `(integration_id, organization_id, tenant_id) WHERE user_id IS NULL AND deleted_at IS NULL`. The service already retires duplicates; the migration repeats that before creating the index. |
| auth sidebar preferences | `user_sidebar_preferences`, `role_sidebar_preferences` | recreate the partial unique indexes with `NULLS NOT DISTINCT`. Today nullable `tenant_id`/`organization_id` rows are unprotected (`Migration20260427143311.ts:49,69`). |

Every other opted-in table already has a suitable key (see the site table). Each migration ships with its snapshot update, per the root `AGENTS.md` migration workflow.

## API Contracts

The wire format is unchanged: same header, same 409 body (`OptimisticLockConflictBody`). The semantics, normative for every opted-in upsert endpoint:

| Request header | Row state | Response |
|----------------|-----------|----------|
| absent | any | Existing endpoint behavior, including **last-write-wins** where already guaranteed (condition g; `TC-SALES-8140`). |
| `1970-01-01T00:00:00.000Z` | absent | 200, row created |
| `1970-01-01T00:00:00.000Z` | absent, but a concurrent insert wins | 409 `optimistic_lock_conflict` (from the unique violation) |
| `1970-01-01T00:00:00.000Z` | exists | 409 `optimistic_lock_conflict`, `currentUpdatedAt` = the real version |
| real version, matching | exists | 200 |
| real version, stale | exists | 409 `optimistic_lock_conflict` |
| real version | absent (deleted meanwhile) | unchanged per-site behaviour (Q2) |

Each touched route's `openApi` description gains one sentence on the reserved version. No new routes or fields.

## Affected sites (confirmed 2026-12-05)

Every row was checked against `origin/main` at `cd4e63f1f0`. "Check" describes today's server behaviour; "Missing + token" is what happens today when the token is sent and no row exists. Paths are relative to `packages/core/src/modules/` unless prefixed.

| Site | Server today | Missing + token | Unique key on natural key | Violation → 409 body | Work before opt-in | Phase |
|------|--------------|-----------------|---------------------------|----------------------|--------------------|-------|
| **feature_toggles** overrides — `api/overrides/route.ts:101-112`, create `commands/overrides.ts:104-108` | checks only `if (existingOverride)`, before the command | proceeds (200) | ✅ `feature_toggle_overrides_toggle_tenant_unique (toggle_id, tenant_id)`, NOT NULL | ❌ 500 "Failed to update override" | check in the command before its update/delete branches and translate token insert collisions; client `components/FeatureToggleOverrideCard.tsx:35` → `buildUpsertOptimisticLockHeader` | **1** |
| search global settings — `search/.../api/settings/global-search/route.ts:90` | always checks; `current` null when no row | proceeds | ✅ `module_configs_scoped_unique` | ❌ 500 | already sends the token (#11682); switch to the constant in Phase 1, translate violation in Phase 2 | 1 / 2 |
| customer_groups terms — `api/customer-groups/[id]/terms/route.ts:229-316` | existing only, before update | proceeds | ✅ `customer_group_terms_group_unique (group_id) WHERE deleted_at IS NULL` | ⚠ 409 with `customer_groups.errors.terms_conflict` (non-standard) | already sends the token; switch to the constant (Phase 1), standard body (Phase 2, Q5) | 1 / 2 |
| warranty_claims settings — `commands/settings.ts:145-192` | existing only | proceeds | ✅ `warranty_claim_settings_scope_unique (organization_id, tenant_id)` | ✅ standard body (reference pattern) | client only: `backend/warranty_claims/settings/page.tsx:1357` | 2 |
| assisted_selling settings — `commands/settings.ts:91-120` | existing only, in `withAtomicFlush` with a locking load | proceeds | ✅ `(tenant, org, store)` | ✅ standard body | no backend page (API-only, `TC-ASSIST-001`); tests and docs only | 2 |
| notifications type overrides — `api/types/route.ts:125-155` | always checks; `current` null when no row | proceeds | ✅ `notification_type_overrides_unique (tenant_id, notification_type_id)` | ⚠ generic `conflict()` | standard body (Q5); client `frontend/NotificationSettingsPageClient.tsx:196` | 2 |
| auth sidebar preferences — `auth/api/sidebar/preferences/route.ts:349-367, 411-431` | existing only, no transaction | proceeds | ⚠ partial unique, but nullable scope columns not NULLS NOT DISTINCT | ❌ | migration (Data Models), translate; client `packages/ui/src/backend/sidebar/SidebarCustomizationEditor.tsx:724` | 2 |
| auth role ACL — `auth/api/roles/acl/route.ts:184-201`, create `commands/acl.ts:440` | existing only, route-level check | proceeds | ✅ `role_acls_active_unique_idx` | ❌ | translate in the command create; client `auth/backend/roles/[id]/edit/page.tsx:248` | 2 |
| auth user ACL — `auth/api/users/acl/route.ts:282-300`, create `commands/acl.ts:498` | existing only | proceeds | ✅ `user_acls_active_unique_idx` | ❌ | translate; client `auth/backend/users/[id]/edit/page.tsx:617`; add the missing unit test | 2 |
| entities entity settings — `entities/api/entity-settings.ts:64-100` | always checks; `current` null when no row; also reads the body `expectedUpdatedAt` | proceeds | ✅ `module_configs_*_unique` (partial, covers null tenant) | ❌ 500 | translate; client `entities/components/EntitySettingsManager.tsx:58-69` (header **and** body) | 2 |
| agent_orchestrator (enterprise) | see `.ai/specs/enterprise/2026-12-05-optimistic-lock-not-yet-saved-version-enterprise-sites.md` | | | | | 2 |
| translations — `translations/api/[entityType]/[entityId]/route.ts:132-179, 284-291` | existing only; GET returns 404 for no row (the client maps it to null) | proceeds | ✅ expression index `entity_translations_scope_uq` | ❌ 500 | translate in `commands/translations.ts:140-151`; client `components/TranslationManager.tsx:257,336`; update `components/__tests__/translation-host-lock.test.ts:37` | 2 |
| integrations state / version — `integrations/api/[id]/state/route.ts:93-107`, `version/route.ts:112-128` | `current` null when no row; the check runs **outside** the advisory-lock transaction (`lib/state-service.ts:72-125`) | proceeds | ✅ `integration_states_scope_unique_idx` | ❌ | move the check inside the transaction (c); translate; clients `backend/integrations/[id]/page.tsx:707,756`, `bundle/[id]/page.tsx:174` | 3 |
| integrations credentials — `credentials/route.ts:331-388` | as above (`withCredentialWriteLock`) | proceeds | ❌ org-level rows have no unique key | ❌ | migration (Data Models); move the check inside the lock; translate; client `backend/integrations/[id]/page.tsx:792` | 3 |
| **sales** quote validity — `sales/commands/settings.ts:204-217` | **creates the default row first** (upsert + ignore), then checks | **409 on every first save** | ✅ `sales_settings_scope_unique (organization_id, tenant_id)` | n/a (on-conflict-ignore) | reorder (c) and split header-less vs token paths (Q8); client `sales/components/QuoteValiditySettings.tsx:53-58` (`CrudForm`) | 3 |
| **ai_assistant** runtime overrides — `packages/ai-assistant/.../AiAgentRuntimeOverrideRepository.ts:277-343, 375` | existing → `enforceVersion`; missing → `enforceRecordGoneIsConflict` | **409** | ✅ four partial unique indexes (`Migration20260508140000.ts:7-10`) | ❌ | relies on the Phase 1 change to `enforceRecordGoneIsConflict` (b); translate; client `lib/runtime-override-client.ts:14` | 3 |
| **data_sync** schedules — `data_sync/lib/sync-schedule-service.ts:149-239` | existing → check (**skipped when no container is passed**); missing → `enforceRecordGoneIsConflict` | **409** | ❌ non-unique `@Index` only; duplicates possible | ❌ | (b); require the container path; migration with dedupe (Q7); translate; clients `components/IntegrationScheduleTab.tsx:335,416`, `backend/data-sync/page.tsx:771,849` | 3 |
| **workflows** code-defined override — `workflows/api/definitions/[id]/route.ts:220-274` | existing only, **but** GET for `code:` ids always returns `updatedAt: null` (`api/definitions/serialize.ts:68`), so even an existing override is unprotected; `customize/route.ts:87-101` has no lock | proceeds | ✅ `(workflow_id, version, tenant_id)` (not partial) | ❌ 500 | expose the override's `updatedAt` in GET first; lock `customize`; translate; client `backend/definitions/visual-editor/page.tsx:2136` | 3 |
| **perspectives** role views — `perspectives/services/perspectiveService.ts:454-534` | the missing-role create path (l.489-502) has **no check**; version comes from body maps; l.528 applies a roleId fallback to other records | n/a (unchecked) | ✅ partial `role_perspectives_live_role_*_uq` | ⚠ 409 `duplicate_name` (`api/[tableId]/route.ts:325-331`) | check before create; fix the l.528 fallback so it applies to the listed record only; standard body; `updated_at` is nullable → backfill nulls or treat null as a conflict for the token (e); client `packages/ui/src/backend/DataTable.tsx:2507-2535` | 3 |
| planner date-specific — `planner/commands/availability-date-specific.ts:221-283` | check in the transaction, before delete/create; `current` null when no rules | proceeds | n/a, no natural key | n/a | **not opted in** (Q3) | — |

Added after the survey: **search web search settings** had no version check at all (#11736). #11785 adds one and opts the page in with a local `NOT_YET_SAVED_VERSION` constant. It switches to the shared constant together with the other local constants in Phase 1 step 5, or in its own follow-up if #11785 merges after Phase 1. Its unique key and violation translation (condition f) are checked in its own opt-in PR, like every other site.

Already fine, no change: `inbox_ops` settings (the row is created on GET, `lib/ensure-settings.ts:40-80`) and SSO config (create-only, 409 `sso.admin.error.alreadyExists`).

Not affected by design: `staff` timesheet preferences. Last-write-wins is documented intent in `staff/api/timesheets/my-preferences/route.ts:182-191`.

Out of scope: sales document numbers and order editing, which have no lock at all.

**Discrepancies with the issue text:**

- The "missing + version → 409" claim for ai_assistant and data_sync is correct, and it comes from the shared `enforceRecordGoneIsConflict`. Other callers of that helper also handle legitimately not-yet-saved rows (`shared/lib/crud/form-sections/extension-sinks.ts:327`, `perspectives/.../perspectiveService.ts:605`, `planner/commands/availability-weekly.ts:217`) and benefit from (b) as well.
- The issue says notifications is "partly covered"; in fact its 409 body is not the standard one.
- Workflows is worse than the issue states: an existing override is also unprotected.

## Internationalization (i18n)

No new strings. Conflicts reuse the shared conflict bar (`surfaceRecordConflict`) and its existing keys. Keep `customer_groups.errors.terms_conflict` for the legacy response during the compatibility window (Q5).

## UI/UX

No visual change. On an opted-in page, the stale first save now shows the existing "Record changed" conflict bar instead of succeeding silently. Pages use `CrudForm` or `useGuardedMutation` as today; no new client component and no new `"use client"` file (the Frontend Architecture Contract is N/A: no new routes, providers or bundles).

## Migration & Compatibility

- **Additive exports:** `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION`, `isNotYetSavedVersion`, `optimisticLockConflictFromUniqueViolation`, `buildUpsertOptimisticLockHeader`.
- **Deprecations (category 3/4, STABLE exports):**
  - `TERMS_NOT_YET_CREATED_LOCK_TOKEN` (`@open-mercato/customer-groups/modules/customer_groups/components/CustomerGroupTermsSection`) and `GLOBAL_SEARCH_NOT_YET_SAVED_VERSION` (`@open-mercato/search/modules/search/lib/global-search-config`) stay exported as `@deprecated` aliases with the same value, for at least one minor version.
  - `UPGRADE_NOTES.md` gets an entry, and this spec is the reference.
- **Behaviour change, `enforceRecordGoneIsConflict` (STABLE function):** callers that receive exactly the reserved version no longer get a 409. Signature and return type are unchanged. This affects only requests that carry version zero against a missing record. Today no client sends it to a caller of this helper. The sites that will are `ai_assistant` and `data_sync` (Phase 3). The other not-yet-saved callers (`extension-sinks.ts:327`, `perspectiveService.ts:605`, `availability-weekly.ts:217`) become able to accept it too, but nothing sends it to them until they opt in. The full caller list and why the change is safe for each group is under Changed shared behaviour.
- **409 body alignment (Q5):** customer group terms and notifications type overrides keep their existing status and response envelope for legacy requests. Phase 2 must document an additive request opt-in for the standard reserved-token first-save conflict envelope and switch each first-party caller to it together with the server change. The terms endpoint already receives the epoch from legacy clients, so the epoch alone cannot select the new envelope there. Pin legacy envelopes in route tests and document the new opt-in in OpenAPI and `UPGRADE_NOTES.md`. Removing a legacy envelope requires the normal deprecation protocol.
- **Database (ADDITIVE-ONLY):** unique indexes for `sync_schedules`, org-level `integration_credentials`, and the sidebar preference indexes recreated with `NULLS NOT DISTINCT`. The dedupe steps soft-delete, so no row is physically removed. Rollback drops the index; soft-deleted duplicates stay recoverable.
- **Unchanged:** `buildOptimisticLockHeader(null)`, the header name and the conflict body type.

## Implementation Plan

### Phase 1 — Shared contract, first site, documentation

1. Add `OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION` and `isNotYetSavedVersion` to `packages/shared/src/lib/crud/optimistic-lock-headers.ts`, with unit tests: the constant equals `new Date(0).toISOString()`; equivalent ISO spellings match; `null`/garbage/real dates do not.
2. Add `optimisticLockConflictFromUniqueViolation` to `optimistic-lock-command.ts` (reusing `isUniqueViolation` and `getUniqueViolationConstraint` from `shared/lib/db/pg-errors.ts`; the existing one-argument `isUniqueViolation` signature is unchanged), with unit tests, including a violation of a different constraint returning `null`.
3. `enforceRecordGoneIsConflict` returns early for the token. Add a test; the existing tests at `__tests__/optimistic-lock-command.test.ts:241-300` stay valid.
4. Add `buildUpsertOptimisticLockHeader` to `packages/ui/src/backend/utils/optimisticLock.ts`. Tests: null, undefined and blank give the token; a real value passes through. The existing `buildOptimisticLockHeader` tests (`__tests__/optimisticLock.test.ts:20,27`) are unchanged.
5. Make `TERMS_NOT_YET_CREATED_LOCK_TOKEN` and `GLOBAL_SEARCH_NOT_YET_SAVED_VERSION` `@deprecated` aliases. Switch their in-repo consumers (`CustomerGroupTermsSection.tsx:407`, `SearchSettingsPageClient.tsx:380`) to the shared constant/helper. If #11785 (web search settings) has merged, switch its local `NOT_YET_SAVED_VERSION` too. Add an `UPGRADE_NOTES.md` entry.
6. **Opt in feature_toggles overrides:**
   - Carry the expected version through the route into `feature_toggles.overrides.changeState`. Check the token against the command's scoped lookup before choosing an update or insert. A token-bearing removal must check the same precondition and perform no delete on absence. Map only a reserved-token collision on `feature_toggle_overrides_toggle_tenant_unique` through the helper; the route's catch already forwards `CrudHttpError`. Keep the existing guard and header-less command behavior.
   - `FeatureToggleOverrideCard.tsx:35` uses `buildUpsertOptimisticLockHeader(overrideData?.updatedAt)`.
   - Verify (e) for `feature_toggle_overrides.updated_at`: NOT NULL, no default.
7. Docs: add "Records created on first save (reserved version zero)" to `concurrency-locking.mdx`. It covers the decision, the API Contracts table (including the header-less last-write-wins contract, condition g), the per-site gate (conditions c, e, f, h, b) and a pointer to `If-None-Match: *` as the ETag successor.
8. Checklist: in `.ai/review-checklist.md` (and the create-app mirror), add "Upsert/settings pages send `buildUpsertOptimisticLockHeader` (or `optimisticLockUpdatedAt={updatedAt ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION}`); the server checks before create and maps the unique violation to the standard 409."

### Phase 2 — Sites whose server already checks only when a row exists

One PR per module. Each site completes the [per-site test set](#testing-strategy).

1. warranty_claims settings (client only).
2. assisted_selling (tests and docs only).
3. notifications type overrides (standard body).
4. customer_groups terms (standard body). Already sends the token, so it ships first in this phase.
5. search global settings (translate the violation). Already sends the token, so it ships first in this phase.
6. entities entity settings.
7. auth role/user ACL.
8. auth sidebar preferences, including the `NULLS NOT DISTINCT` migration.
9. translations, including the client test update.
10. Enterprise sites (`agent_orchestrator`): one enterprise PR, per `.ai/specs/enterprise/2026-12-05-optimistic-lock-not-yet-saved-version-enterprise-sites.md`.

### Phase 3 — Sites needing server changes

1. integrations state/version/credentials: move the check inside the lock; credentials migration.
2. sales quote validity: reorder (c) and split the token/header-less paths (Q8). `TC-SALES-8140`'s header-less concurrency test MUST still pass unchanged; add a token-based variant where one of two concurrent first saves gets 409.
3. ai_assistant runtime overrides: needs Phase 1 step 3.
4. data_sync schedules: migration with dedupe, require the container path, needs Phase 1 step 3.
5. workflows code-defined override: GET exposes the override's `updatedAt`; lock `customize`.
6. perspectives role views: check before create, scope the l.528 fallback, handle nullable `updated_at`.

`planner` stays out (Q3) until a follow-up designs the advisory-lock serialisation.

### File manifest (Phase 1)

| File | Action | Purpose |
|------|--------|---------|
| `packages/shared/src/lib/crud/optimistic-lock-headers.ts` | Modify | constant and predicate |
| `packages/shared/src/lib/crud/optimistic-lock-command.ts` | Modify | unique-violation helper; `enforceRecordGoneIsConflict` token branch |
| `packages/ui/src/backend/utils/optimisticLock.ts` | Modify | `buildUpsertOptimisticLockHeader` |
| `packages/customer-groups/src/modules/customer_groups/components/CustomerGroupTermsSection.tsx` | Modify | deprecated alias, use the shared constant |
| `packages/search/src/modules/search/lib/global-search-config.ts`, `frontend/components/SearchSettingsPageClient.tsx` | Modify | deprecated alias, use the shared helper |
| `packages/core/src/modules/feature_toggles/commands/overrides.ts`, `components/FeatureToggleOverrideCard.tsx` | Modify | first opted-in site |
| `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx` | Modify | "reserved version zero" section |
| `.ai/review-checklist.md`, `packages/create-app/agentic/shared/ai/review-checklist.md` | Modify | checklist rule |
| `UPGRADE_NOTES.md` | Modify | deprecations |

### Testing strategy

**Per opted-in site (required, conditions f and g):**

1. **Unit, server:**
   - no row + token → saves;
   - existing row + token → 409 `optimistic_lock_conflict` with `currentUpdatedAt` = the real version;
   - concurrent unique violation (mock the insert to throw a 23505-shaped error) → 409 with the standard body, not a 500;
   - no header → preserves the existing endpoint response and concurrency semantics.
   - for a separate route and command lookup, pause the token request after the route observes absence, commit a competing insert, then resume and assert 409 and the winner’s value unchanged. Exercise token-bearing removal where the same endpoint can delete.
2. **Unit, client:** when `updatedAt` is null, the page sends `1970-01-01T00:00:00.000Z` in the header (or via `optimisticLockUpdatedAt`); when it is set, it sends the real value; after a successful first save, the next save sends the real version from the save response, never the token again (condition h).
3. **Integration (two actors):** a self-contained Playwright/API step. Fixture: ensure no row (delete via API in setup). Actor B saves first with the token → 200. Actor A saves with the token → 409, and the conflict bar is visible on UI sites. Teardown removes the row. Add an overlapping-write case for the actual natural-key violation, with both requests reaching the absent-row branch before either writes. Assert the loser receives the documented response and the winner remains unchanged. Extend the existing specs where they exist (`TC-LOCK-OSS-031/032/034/041/044/048`, `TC-NOTIF-015`, `TC-CGRP-014`, `TC-SALES-8140`). Add new ones where none exist: data_sync schedules, integrations state/credentials, translations, agent settings, warranty_claims settings.

**Existing tests that assume "no version, so no check", reviewed:**

| Test | Verdict |
|------|---------|
| `packages/shared/src/lib/crud/__tests__/optimistic-lock-command.test.ts` (:83, :104, :116, :216, :241-300, :342, :355, :411) | Stay valid (additive design). Add token cases next to `enforceRecordGoneIsConflict` (:242). |
| `packages/ui/src/backend/utils/__tests__/optimisticLock.test.ts` (:20, :27) | Stay valid; `buildOptimisticLockHeader(null)` is unchanged. Add new tests for the upsert helper. |
| `feature_toggles/api/overrides/__tests__/optimistic-lock.test.ts:71` ("skips the lock when no override row exists yet", stale non-zero header) | Stays valid under Q2. Add a token case beside it. |
| `integrations/api/__tests__/optimistic-lock.test.ts:234`, `translations/api/__tests__/optimistic-lock.test.ts:82` | Same as above (real version, row absent → unchanged). |
| `translations/components/__tests__/translation-host-lock.test.ts:37` (asserts no header for a new row) | **Changes** when translations opts in: expects the token. |
| `data_sync/api/schedules/__tests__/optimistic-lock.test.ts:135` (missing row + version → 409) | Stays valid for a real version; add "missing row + token → saves". |
| `sales/__integration__/TC-SALES-8140-default-quote-validity.spec.ts:92` (two header-less first writes → both 200) | **Must stay unchanged** (condition g). |

## Risks & Impact Review

### Data integrity failures

#### A page opts in before its server is ready
- **Scenario:** A page sends the token to a server that creates before it checks (sales), or treats "missing + version" as gone (ai_assistant / data_sync before Phase 1 step 3). Every first save gets a 409.
- **Severity:** High
- **Affected area:** that page's first save.
- **Mitigation:** Opt-in is gated per site by conditions b, c, e, f and h. The per-site unit test "no row + token → saves" fails before merge. Phase order puts the server-change sites last.
- **Residual risk:** Low. A site could skip its tests; review catches this through the checklist rule.

#### Concurrent first saves
- **Scenario:** Two token saves overlap; both see no row.
- **Severity:** Medium
- **Affected area:** every opted-in table.
- **Mitigation:** Condition f: a unique key plus translation to the standard 409. NULL-scope columns are covered by `NULLS NOT DISTINCT` / `coalesce` indexes. The table without a key (planner) is not opted in.
- **Residual risk:** None for opted-in tables.

#### A real row with epoch `updated_at`
- **Scenario:** A row whose `updated_at` equals epoch makes a stale token save match it and overwrite.
- **Severity:** Medium
- **Affected area:** the site in question.
- **Mitigation:** Condition e audit (none found repo-wide). The per-site check is repeated in each opt-in PR. Perspectives' nullable `updated_at` is handled explicitly.
- **Residual risk:** Low. A future migration could add an epoch default; the checklist rule covers it.

#### A page forgets to opt in
- **Scenario:** A new upsert page uses `buildOptimisticLockHeader(null)`.
- **Severity:** Medium
- **Affected area:** that page.
- **Mitigation:** The checklist rule and the docs section.
- **Residual risk:** Accepted. This is the cost of the opt-in decision. A later lint or audit could flag `buildOptimisticLockHeader(x?.updatedAt ?? null)` on upsert routes.

### Cascading failures & side effects

- No events, subscribers or caches change. Undo of a create still removes the row, and the next GET returns `updatedAt: null`, so the page sends the token again. Correct.
- `enforceRecordGoneIsConflict` callers on by-id paths: a client never holds version zero for a by-id record, so the early return cannot hide a real deletion.

### Tenant & data isolation risks

- Every unique key includes the tenant/org scope, and every lookup stays scoped as today. The re-read of the winner after a violation (Q4) uses the same scoped `where`. No cross-tenant data is exposed. `currentUpdatedAt` is the caller's own scope's row version.

### Migration & deployment risks

#### Unique-index migrations on existing duplicates
- **Scenario:** `sync_schedules` or org-level `integration_credentials` already hold duplicates, so `CREATE UNIQUE INDEX` fails.
- **Severity:** Medium
- **Affected area:** data_sync, integrations deploys.
- **Mitigation:** The same migration soft-deletes the duplicates first (Q7). The migration is idempotent (`IF NOT EXISTS`), and the tables are small (one row per integration/scope).
- **Residual risk:** Low. A deploy that runs the app before the migration keeps today's behaviour until the index exists.

#### Changed 409 body for terms / notifications
- **Scenario:** An external API client matched `customer_groups.errors.terms_conflict`.
- **Severity:** Low
- **Affected area:** API consumers.
- **Mitigation:** Preserve the legacy envelope and test it separately from the opted-in standard envelope. Document the request opt-in in OpenAPI and `UPGRADE_NOTES.md`.
- **Residual risk:** Accepted.

### Operational risks

- Blast radius is one page per PR. No new monitoring is needed; the 409 rate per `resourceKind` is visible in the existing debug logging (`OM_OPTIMISTIC_LOCK` debug). No storage growth.

## Final Compliance Report — 2026-12-05

### AGENTS.md files reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`
- `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx` (optimistic-locking guide, Task Router row)
- `.ai/specs/2026-05-28-optimistic-locking-coverage-completion.md`
- `packages/shared/src/lib/crud/optimistic-lock{,-command,-headers}.ts`
- `.ai/review-checklist.md`

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | Optimistic locking on user-editable entities; non-CrudForm writes use `withScopedApiRequestHeaders(buildOptimisticLockHeader(...))` and `surfaceRecordConflict` | Compliant | The upsert helper wraps `buildOptimisticLockHeader`; conflicts reuse `surfaceRecordConflict` / CrudForm |
| root AGENTS.md | Never skip tenant/organization scoping | Compliant | Unique keys and re-reads include scope |
| root AGENTS.md | No direct ORM relationships between modules | N/A | No new entities |
| root AGENTS.md | Ask before changing public contracts | Compliant | Changes are additive; two deprecated aliases follow the protocol; the user decided the contract shape |
| root AGENTS.md | Include migration files and snapshots; never run `db:migrate` in a PR | Compliant | Per-site index migrations with snapshot updates |
| root AGENTS.md | Never hard-code user-facing strings | Compliant | No new strings |
| BACKWARD_COMPATIBILITY.md | Deprecation protocol (JSDoc, bridge ≥1 minor, UPGRADE_NOTES, spec reference) | Compliant | Migration & Compatibility section |
| BACKWARD_COMPATIBILITY.md §8 | Database schema ADDITIVE-ONLY | Compliant | Unique indexes only; dedupe soft-deletes |
| root AGENTS.md | Integration tests self-contained, created/cleaned fixtures | Compliant | Testing strategy |
| root AGENTS.md | Use `findWithDecryption` | N/A | No new reads of encrypted columns; re-reads reuse the site's existing read helper |

### Internal consistency check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | The unique keys back the "concurrent insert → 409" row |
| API contracts match UI/UX | Pass | No UI change beyond the existing conflict bar |
| Risks cover all write operations | Pass | Per-site writes covered by the site table and the per-site tests |
| Commands defined for all mutations | Pass | Existing commands reused; no new mutations |
| Cache strategy covers all read APIs | N/A | No cache changes |

### Non-compliant items

None.

### Verdict

**Fully compliant.** Ready for review; not approved until a maintainer signs off.

## Changelog

### 2026-12-05
- Initial specification, from issue #11705 plus the user's decisions (token = reserved version zero; opt-in rollout; conditions a–g). Every affected-site row was confirmed against `origin/main` `cd4e63f1f0`. Open questions were resolved with reversible autonomous defaults (Q1–Q8).

### 2026-12-05 — review fixes
- Condition f and Q4: the winner is re-read on a fresh `EntityManager` outside the failed transaction (a unique violation aborts it; `25P02`).
- New condition h: after a successful save the page sends the real version, not the token; client test added.
- `optimisticLockConflictFromUniqueViolation` filters by constraint through `getUniqueViolationConstraint`; `isUniqueViolation` keeps its signature.
- Listed every `enforceRecordGoneIsConflict` caller and why the change is safe for each group.
- Added web search settings (#11785).
- Moved enterprise site details to `.ai/specs/enterprise/2026-12-05-optimistic-lock-not-yet-saved-version-enterprise-sites.md`.
- Compliance verdict no longer self-approves.

### Review — 2026-12-05
- **Reviewer:** Agent
- **Security:** Passed. Tenant-scoped keys and re-reads; no new data exposure.
- **Performance:** Passed. One extra indexed point lookup at most per first save; the index migrations are on small tables.
- **Cache:** Passed (N/A).
- **Commands:** Passed. Existing commands and undo unchanged.
- **Risks:** Passed.
- **Verdict:** No blocking findings; ready for human review.

### 2026-12-05 — follow-up review fixes
- Require reserved-token enforcement at the actual write decision, including update and removal interleavings.
- Preserve legacy header-less concurrency behavior and bridge existing 409 envelopes through explicit opt-in.

### 2026-12-07 — eCommerce package move
- Updated module paths after the eCommerce modules moved out of @open-mercato/core into their own packages.
