# Microsoft 365 contacts import into the CRM

- **Status**: Draft
- **Date**: 2026-12-02
- **Scope**: OSS
- **Packages / modules**: `packages/channel-ms365` (module `channel_ms365`) for everything Microsoft-specific; `packages/core` module `customers` for the provider-agnostic matching rules
- **Related specs**:
  - `.ai/specs/2026-09-04-ms365-graph-email-channel.md`: the Microsoft 365 provider, its OAuth flow and per-user tokens. This spec builds on it. Its planned phase 2 (push) is unrelated.
  - `.ai/specs/2026-09-04-customers-email-domain-blind-index.md`: **prerequisite**. It adds `primary_email_hash`, `domain_hash`, `normalizeDomains` and `findCompaniesByDomains`.
  - `.ai/specs/2026-10-13-sync-xero-phase-1-connect-and-contacts.md`: prior art for importing contacts and matching companies through customers commands.
  - `.ai/specs/2026-03-29-sync-excel-customers-import-foundation.md`: prior art for a preview-then-import flow into `customers`.
  - `.ai/specs/2026-10-22-crm-contact-points.md`, `.ai/specs/2026-10-22-crm-contact-permissions-and-consent-history.md`, `.ai/specs/2026-10-22-crm-record-creation-provenance.md`, `.ai/specs/2026-08-10-address-contact-and-tax-fields.md`, `.ai/specs/2026-10-22-crm-company-enrichment.md` (its preview-then-apply pattern)

---

## TLDR

**Key points**
- A CRM user opens **Import from Microsoft 365**. The page fetches their Outlook contacts through Microsoft Graph using the per-user token their Microsoft 365 channel already holds. The user reviews the contacts and imports only the ones they choose, as CRM people, optionally linked to a CRM company.
- **Company matching uses the email domain.** If a CRM company already has the contact's email domain (`customer_companies.domain`, possibly set by another user), it is proposed as the default link. Free-mail domains (gmail.com, outlook.com, wp.pl, onet.pl, …) never produce a match or a new company. The free-mail list is a built-in default that each organization can extend or trim.
- **Deduplication** runs against existing people by email. A separate link table remembers which Outlook contact a user already imported, so contacts without an email are not imported twice either.
- **One-way and read-only.** Only `Contacts.Read` is requested, and nothing is ever written to Outlook. Contact data is not stored outside the CRM records the user chooses to create, except the encrypted, job-scoped request (user-entered names and company names), which is cleared when the job ends, and the Graph contact ids kept in the link table (pseudonymous; removed when the linked person is deleted). A pending link left by a crash, and the request of a row a dead worker left behind, are removed within 30 days (respectively at abandonment) while the retention schedule runs or the organization imports again; the residual without a scheduler is in Retention.

**Scope**
- Phase 1 (core `customers`): free-mail domain policy (defaults plus a per-organization override, with a settings API) and the provider-agnostic `customerContactMatchService`.
- Phase 2 (`channel-ms365`, plus a few customers files: the free-mail settings section and its registration in `CustomersConfigurationSections.tsx`, the People page's `ids` URL parameter, and customers i18n): `Contacts.Read` opt-in, Graph contacts client, review page, the fetch and import APIs, the import worker and the import link table.
- Phase 3 (`channel-ms365`): tenant selectivity policy, covering which Outlook folders and categories may be imported, who owns imported records, and whether only contacts with a business domain may be imported.

**Concerns**
- Correct email and domain lookups on encrypted tenants depend on the blind-index spec. Without it, a domain match silently misses (see Q1).
- Existing Microsoft 365 connections must be reconnected once to grant `Contacts.Read`. The hub has no incremental consent.
- Importing personal data from a mailbox into a shared CRM is a GDPR-relevant processing decision. The design minimises the data, never infers consent, and records provenance. The lawful basis is still the operator's call, and the user guide says so.

---

## Open Questions

All questions were resolved on 2026-12-02: Q2–Q6 as proposed, Q1 with the stacking decision below. The spec is written against these decisions.

| # | Question | Decision |
|---|---|---|
| Q1 | The blind-index spec (`2026-09-04-customers-email-domain-blind-index.md`) is not implemented, so `findCompaniesByDomains` does not exist and `domain` / `primary_email` cannot be looked up by equality on encrypted tenants. Should this spec wait for it, or carry its own lookup? | **Ship the spec now; stack the implementation on the blind-index implementation PR.** This spec merges independently. The blind-index implementation is [open-mercato/open-mercato#10302](https://github.com/open-mercato/open-mercato/pull/10302) (merged into `main` on 2026-12-04), which ships `normalizeDomains`, `findCompaniesByDomains` (already querying the `d` / `www.d` variants) and the `primary_email_hash` arm of `findPeopleByAddresses`. The Phase 1 implementation builds on `main`. No weaker lookup of our own is carried, because that would ship a second, divergent matching path. This spec remains the first in-core caller of `findCompaniesByDomains`. |
| Q2 | `Contacts.Read` in the default Microsoft 365 scopes, or opt-in? | **Opt-in** (decided as proposed). The Microsoft 365 client config (the `integration_credentials` row without a user) gets `contactsImportEnabled` (default `false`). Requesting a new scope by default would make every new connection ask for contacts consent. Where admin consent is required, it would also break mail-only connections until an admin re-consents. |
| Q3 | "Only a given salesperson's customers": is this record-level visibility (others cannot see them) or import-time selectivity (only chosen contacts enter the CRM, owned by the importer)? | **Import-time selectivity and ownership** (decided as proposed). Phase 2 sets `ownerUserId` to the importer. Phase 3 adds tenant rules (folders, categories, business-domain-only, owner mode). Record-level visibility does not exist in `customers` (owner carries no access meaning, see `2026-09-24-crm-deal-owner-assignment.md`) and is out of scope. |
| Q4 | Should a contact that matches an existing CRM person update that person (fill empty fields, add the email)? | **No** (decided as proposed). Matched contacts are shown as *Already in CRM* and skipped. Merging or enrichment is a separate feature, and multi-email storage is still being designed in `2026-10-22-crm-contact-points.md`. |
| Q5 | Which default roles get the new `channel_ms365.contacts.import` feature? | `superadmin`, `admin`, `employee` (decided as proposed). Salespeople are typically employees, and the page still requires `customers.people.manage`. |
| Q6 | Scope cohesion: three options — (a) keep one spec; (b) split Phase 1 (free-mail policy and match service, a generic customers capability other importers could use) into its own spec; (c) split Phase 3 (optional selectivity policy; Phase 2 already ships import-time selectivity and importer ownership) into a follow-up spec. | **(a) Keep one spec** (decided). Dependency direction is Phase 3 → Phase 2 → Phase 1: Phase 2 cannot work without Phase 1, and Phase 1 has no consumer until Phase 2 lands. Phase 1 still ships as its own PR because it touches a different package and has a different reviewer audience; that PR merges a DI service and a settings route without an in-repo caller, an explicit exception to "integrated through real call sites" (as the blind-index spec argues for its helpers), justified because Phase 2 follows directly. The maintainer may instead release Phase 1 together with Phase 2. Its settings section describes the list generically (used by contact importers to decide company suggestions). Phase 3 stays here because the "only my customers" selectivity (Q3) is part of this feature's stated scope; it ships as its own PR after Phase 2, and the maintainer may move it into a follow-up spec instead. The `findCompaniesByDomains` / `findPeopleByAddresses` option additions are recorded in the blind-index spec's changelog by the Phase 1 PR, on top of #10302 (which itself rewrites that spec). |

---

## Overview

Sales teams keep most of their working relationships in Outlook. When a team adopts Open Mercato, those contacts have to be typed in again or exported to CSV and pushed through the Excel import. The CSV route loses the link to the source, cannot tell which contacts are already in the CRM, and drags every private contact into the shared CRM.

Open Mercato already connects Microsoft 365 mailboxes per user through Microsoft Graph (`channel-ms365`). The same delegated token can read the user's Outlook contacts once the `Contacts.Read` permission is granted. This spec adds a **selective, user-driven import**:

1. fetch the user's Outlook contacts;
2. show which are already in the CRM and which company each would belong to;
3. let the user choose;
4. create only the chosen people (and new companies where the user asks for one) through the existing `customers` commands.

> **Market reference**
> - **HubSpot** associates contacts with companies by email domain and skips free email providers. We adopt the rule, a configurable free-mail list, and default company association.
> - **Pipedrive** and **Zoho CRM** offer continuous two-way Outlook contact sync. We reject this, because the requirement is explicitly "do not clutter the CRM or Outlook". Two-way sync writes CRM data back into mailboxes and imports everything by default.
> - **Twenty** and **EspoCRM** import contacts in batches without a review step. We reject this, because the review step is the point of the feature.

## Problem Statement

1. **No path from Outlook to the CRM.** `channel-ms365` reads mail only. Contacts reach the CRM only by hand or through CSV.
2. **Bulk import clutters the CRM.** A mailbox's contact list mixes customers, suppliers, colleagues and private contacts. The requirement is that users import only their own business contacts, and only those they pick.
3. **Duplicates.** Several salespeople know the same customer. Without email dedup and company matching, each import creates another copy of the same person and another copy of the company.
4. **Companies by domain are not trivial.** Matching `jan@acme.com` to *Acme* only works for business domains. Matching on `gmail.com` would link half the CRM to one bogus company. The list of public domains is regional (wp.pl, onet.pl, interia.pl in Poland), so it must be configurable.
5. **Matching on encrypted data.** `primary_email` and `domain` are encrypted with random IVs. An equality lookup returns nothing on encrypted tenants until the blind-index spec lands (Q1).

## Proposed Solution

### Generic mechanism vs tenant-specific rules

| Concern | Where it lives | Why |
|---|---|---|
| Free-mail domain classification (default list + per-org override) | `customers` (core) | A CRM rule independent of Microsoft. Any future importer (Google contacts, CardDAV, lead capture) needs the same rule, and each organization's market decides which domains are public. |
| Person dedup by email, company suggestion by domain | `customers` (core), DI service `customerContactMatchService` | Encapsulates encrypted lookups (`findPeopleByAddresses`, `findCompaniesByDomains`) that must not be reimplemented in provider packages. Lesson: `cross-module-query-precedent-is-not-permission-to-copy.md`. |
| Graph contacts client, scopes, review page, import worker, import link table | `channel-ms365` | Provider-specific. AGENTS.md: "Put every external integration provider in a dedicated npm workspace package". |
| Creating people and companies | Existing `customers.people.create` / `customers.companies.create` commands via `commandBus` | The sanctioned cross-module write path, the same one `sync_excel` and the Xero spec use. |
| Which contacts are offered, who owns imported records (Phase 3) | Per-organization policy in `channel-ms365` (`channel_ms365_contact_import_policies`) | Client-specific ("only my customers") rules are configuration, not code. |

### Design decisions

| # | Decision | Rationale |
|---|---|---|
| D1 | **Live review, no staging copy of the contact list.** The review page reads Graph page by page. Nothing from Outlook is persisted until the user imports a contact; then only the contact's Graph id in the link table (and the job-scoped request while the job runs). | Storing a mailbox's full contact list (mostly people who will never be imported) would create a second store of personal data that needs encryption, retention and erasure handling. Live paging keeps that data out of the database entirely. |
| D2 | **Import runs as a queued job with a `ProgressJob`.** The request stores only the user's decisions. The worker re-reads each chosen contact from Graph by id. | Up to 500 selected contacts, each with up to two commands, do not fit the request path. Re-reading from Graph makes the imported values authoritative rather than client-supplied. Progress reaches the UI over SSE (lesson `new-progress-ui-must-use-sse-not-fresh-polling-loops.md`). |
| D3 | **Provider-owned import link table** (`channel_ms365_contact_import_links`), not `SyncExternalIdMapping` | `SyncExternalIdMapping` is 1:1 per local record and has no user dimension. `storeExternalIdMapping` re-points an existing row matched by local id, so two salespeople importing the same person from two mailboxes would overwrite each other's mapping. The link table is keyed by `(user, Graph contact id)`. |
| D4 | **`Contacts.Read` is opt-in per tenant** (`contactsImportEnabled` in the tenant client config), and existing users reconnect once | See Q2. The hub has no incremental consent. Reconnecting through the existing initiate → callback flow overwrites the per-user credentials row and heals the existing channel row in place: `createConnectedChannelRow` matches it on `(tenant, user, provider, externalIdentifier)` and preserves `channelState`. |
| D5 | **Read-only Graph surface.** The contacts client exposes only `GET` methods, and only `Contacts.Read` (never `Contacts.ReadWrite`) is requested | Satisfies "do not clutter Outlook" by construction. A unit test asserts that the contacts client issues no non-GET request. |
| D6 | **Existing people are skipped, not updated** | See Q4. |
| D7 | **Free-mail override stored on `CustomerSettings`** (new nullable `jsonb` column), not in `module_configs` | `CustomerSettings` is per organization (unique on `organization_id, tenant_id`). `module_configs` is unique per `(module_id, name, tenant_id)`, so it cannot hold a per-organization value. Unlike the existing `customers.settings.save_*` commands, which have no undo and no lock, the new command defines undo and optimistic locking explicitly (see Commands & events). Locking is scoped to the override's own `updatedAt` inside the JSON, not the shared row's `updated_at`, so saving another settings section never makes this one conflict. |
| D8 | **Creator stays null; owner is the importer** (Phase 3 can switch owner off) | Commands run in the worker with `auth: null`, `systemActor: true`, `organizationIds: [organizationId]`, `syncOrigin: 'channel_ms365_contacts'` and `auditCorrelation: { importId }`. This extends the Shopify importer's context (`organizationIds`, `systemActor`, `syncOrigin`) with `auditCorrelation` and an explicit `organizationScope`. The audit correlation ties every action-log entry to the import. `runAs` was considered and rejected: `CommandRunAsContext.source` is typed `'agent'` only, so using it for imports would be a contract change, outside this spec. `resolveCreatorUserId` therefore records `created_by_user_id = null`, consistent with the provenance spec's rule for service imports. The importer is recorded as `ownerUserId` on each record (unless the Phase 3 policy sets `ownerMode: 'none'`) and always as `user_id` on the import row and link, so provenance survives either owner mode. Synthesising a user `auth` inside a worker is avoided on purpose, and so is `buildTrustedCommandContext({ actorType: 'user', actorId: importer })`: it would record the importer as the actor and creator, which the provenance spec forbids for service imports (null creator). Passing `metadata.actorUserId = importer` with the system context would make action-log entries undoable by the importer while keeping a null creator; it departs from the trusted-context 'system' audit shape, so it is left out unless the maintainer asks for it (see Undo contract). |
| D9 | **No `bulkImport` side-effect suppression** | Imports are small (≤ 500 rows). Normal events keep search indexing, email linking subscribers and notifications correct. The Xero spec makes the same choice. |
| D10 | **One active import per user and organization, a row lease, a pending link and an in-job memo; no cross-user serialization** | The customers create commands fork their own `em` and commit in their own transaction, so they cannot run inside a `withAdvisoryXactLock` callback (its contract forbids I/O outside `txEm`) or join an outer transaction. Within one job the items run one after another, and a re-match right before each create plus the memo of records the job created prevent a job from duplicating its own records. The row lease (with a 45 s takeover and one bounded re-check) makes stalled redeliveries safe, and the pending link is durable evidence for the crash window. Two users importing the same new customer in the same seconds can still both create it; that race is accepted, as for manual creates and the Excel import. So is a person whose email is edited while a job runs: the job-start fallback window may still map the old email to that person (`skipped_existing` or a stale link suggestion). Rejected for now: per-organization serialization (one running import per organization plus a queue-driven wait loop). It removes that rare race but needs a self re-enqueue loop, which the queue and progress guides forbid ("Never implement custom job queues or polling loops"), a shipped queue qualification and shared-slot handling. It is the documented follow-up if duplicates are observed in practice. |

### Alternatives considered

| Alternative | Why rejected |
|---|---|
| A `data_sync` adapter (`DataSyncAdapter.streamImport`) | `data_sync` is batch-only: no per-item review, no per-user selection, overlap checks per integration rather than per user, and `SyncExternalIdMapping` semantics (D3). Its run history and progress add little over a `ProgressJob`. |
| Staging table holding the fetched contacts | Rejected by D1: it stores personal data for contacts nobody chose to import. Server-side filtering across pages is the only feature lost; Phase 3 restores the useful filters at the Graph level (folders, categories). |
| Continuous or automatic sync of all contacts | Contradicts the requirement not to clutter the CRM. A later "watch a folder" mode can build on Phase 3. |
| Microsoft Graph People API (`/me/people`) | Returns relevance-ranked people the user interacted with, not the curated contact list, and needs `People.Read`. Outlook contacts are what salespeople maintain. |
| Adding `Contacts.Read` to the default scopes | See Q2 / D4. |
| A generic "contact source" registry in core with a review UI shared by providers | Only one provider exists today. The matching rules are shared through the core service; the UI and fetching stay provider-owned until a second provider shows which parts are really common. |

## User Stories / Use Cases

- **A salesperson** wants to import only their business contacts from Outlook, so that the CRM contains their customers without their private address book. → Review page, selection, Phase 3 folder/category rules.
- **A salesperson** wants imported people linked to the right company automatically when a colleague already created it, so that they do not create *Acme* twice. → Domain matching (Phase 1), default company decision (Phase 2).
- **A salesperson** wants contacts already in the CRM marked and not re-imported. → Email dedup, import links.
- **An administrator** wants to add regional free-mail domains (e.g. a local provider's domain missing from the defaults) or remove a default one their customers really use for business. → Free-mail settings (API in Phase 1, settings UI in Phase 2).
- **An administrator** wants to restrict imports to one Outlook folder or category and decide who owns imported records. → Tenant policy (Phase 3).
- **A data protection officer** wants to know where an imported record came from and that consent was not invented. → `source`, link table, import row, no consent writes.

---

## Architecture

### Components

```
┌──────────────────────────── packages/channel-ms365 (module channel_ms365) ────────────────────────────┐
│ backend/channel_ms365/contacts-import/page.tsx ── apiCall ──► GET  /api/channel_ms365/contacts/status    │
│   (review UI, DataTable, selection state)        ──────────► GET  /api/channel_ms365/contacts           │
│                                                  ──────────► POST /api/channel_ms365/contacts/imports   │
│                                                  ──────────► GET  /api/channel_ms365/contacts/imports/:id│
│                                                  ────────► DELETE /api/channel_ms365/contacts/imports/:id│
│ api/post/test-seed (OM_ENABLE_TEST_CHANNEL_SEEDING only)                                                 │
│ widgets: toolbar button on data-table:customers.people.list:toolbar                                      │
│ lib/contacts-access.ts   → resolves the caller's ms365 channel + refreshed token (hub helpers)            │
│ lib/graph-contacts-client.ts (GET-only; swappable via setGraphContactsClient)                            │
│ lib/contact-mapping.ts   → Graph contact → candidate / person + company inputs                           │
│ workers/contacts-import.ts (queue `channel-ms365-contacts-import`) → commandBus customers.* commands      │
│ workers/contacts-import-retention.ts, lib/contact-import-store.ts (row lease, keepalive, reconciliation)  │
│ data/entities.ts: Ms365ContactImport, Ms365ContactImportLink                                             │
│ subscribers/purge-links-on-person-deleted.ts (customers.person.deleted)                                   │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
                 │ DI (tryResolve)                                   │ commandBus.execute
                 ▼                                                   ▼
┌──────────────────────────── packages/core/src/modules/customers ─────────────────────────────────────────┐
│ lib/freeMailDomains.ts (DEFAULT_FREE_MAIL_DOMAINS, isFreeMailDomain, resolveFreeMailPolicy)               │
│ lib/contactMatch.ts  → customerContactMatchService (DI)                                                  │
│      uses findPeopleByAddresses + findCompaniesByDomains + normalizeDomains (blind-index spec)            │
│ api/settings/free-mail-domains/route.ts  + command customers.settings.save_free_mail_domains             │
│ backend/config/customers: "Free-mail domains" section                                                    │
│ commands customers.people.create / customers.companies.create (unchanged)                               │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Cross-module touchpoints

| Touchpoint | Mechanism | Glue owner | Behaviour when the peer is absent |
|---|---|---|---|
| `channel_ms365` → matching rules | DI service `customerContactMatchService`, resolved with `tryResolve(container, 'customerContactMatchService')` (`@open-mercato/shared/lib/di/tryResolve`) | `channel_ms365` | Only an unregistered service (`undefined`) maps to `crm_unavailable`. A construction error propagates and is reported (`reportError`), never masked. With `customers` disabled, the module-registry grant filter removes the `customers.*` features, so the contacts and import routes answer `403` before the handler runs. `GET contacts/status` (which requires only `channel_ms365.contacts.import`) reports `crmAvailable: false`, and the page shows its `<EmptyState>` gate. The toolbar widget targets a customers spot and so does not render. Mail features are unaffected. |
| `channel_ms365` → create people/companies | `commandBus.execute('customers.people.create' \| 'customers.companies.create')` | `channel_ms365` | The same `tryResolve` check runs before enqueue. The worker fails the job with `crm_unavailable` if the service or the commands are not registered at execution time. |
| `channel_ms365` → user's channel and token | Hub library: `CommunicationChannel` read via `findOneWithDecryption`, `integrationCredentialsService.resolve`, `refreshCredentialsIfNeeded`, `classifyOutboundError` / `isReauthError` | `channel_ms365` (it already `requires: ['communication_channels','integrations']`) | N/A — hard requirement already declared. |
| `customers` → `channel_ms365` | Event `customers.person.deleted` → subscriber in `channel_ms365` | `channel_ms365` | Event is fire-and-forget for customers; no customers code knows about Microsoft. |
| People list → import page | Widget injection into `data-table:customers.people.list:toolbar` (existing spot) | `channel_ms365` | Button absent when the module is disabled. |

No ORM relations cross modules. `Ms365ContactImportLink.person_entity_id` and `company_entity_id` are plain UUID columns.

**Coupling gate.** CI runs `yarn check:module-coupling --fail` (`packages/cli/src/lib/module-coupling/analyze.ts`), and Phase 2 must pass it:
- each `optionalRequires` entry has an English capability label, `channel_ms365.optionalRequires.customers` and `channel_ms365.optionalRequires.scheduler`, in `channel_ms365/i18n/en.json` (rule R1);
- every non-test `channel_ms365` file that contains an `/api/customers/...` or `/backend/customers/...` string, or value-imports the customers module, carries guard evidence in the same file (rule R2). The review `page.tsx` calls `useModuleEnabled('customers')` and renders the CRM-unavailable state when it is false; the toolbar widget names `customers.people.manage` in its `features`. No provider file value-imports customers code: `contact-mapping.ts` keeps its own length and email limits (see Field mapping);
- the Phase 2 integration specs, which call customers APIs, declare `export const integrationMeta = { dependsOnModules: ['customers'] }` (rule R4).

### Fetch flow (review page)

```
GET /api/channel_ms365/contacts?cursor=<opaque>&pageSize=50
  auth (ctx.auth), org scope (resolveOrganizationScopeForRequest) — one container per request
  1. contacts-access: load caller's ms365 channel (user_id = auth.sub, provider_key 'ms365', not deleted, is_active,
     credentials_ref set; the hub's disconnect command sets status 'disconnected', is_active false and
     credentials_ref null without deleting the row, while the profile page's Disconnect calls
     DELETE /api/communication_channels/channels/:id, which soft-deletes the channel; both leave the per-user
     credentials row behind, so an inactive, disconnected or deleted channel counts as none and its orphaned
     token is never used). The hub
     binds a connection and its per-user credentials row to auth.orgId at OAuth initiate (the user's home
     organization; for a super-admin, the organization selected at that moment). The hub keeps one credentials
     row per user, organization and provider (integration id channel_ms365), shared by all of the user's ms365 channels and
     overwritten at each connect, so it holds the token of the mailbox connected last. The row is keyed by
     tenant, organization (channel.organizationId ?? tenantId, where the OAuth callback stored it), user and
     integration id, so a super-admin who connected from two organizations has two rows. Selection: list the
     user's active ms365 channels and keep those bound to the selected organization; when none is, the gates
     below report channel_without_organization or channel_in_other_organization for the most recently connected
     one before any credentials check, so Reconnect is only offered in the organization the mailbox belongs to.
     Resolve the selected organization's row with the scope below and pick the kept channel whose
     externalIdentifier equals, case-insensitively, the email stored in it. A resolved
     blob that does not parse as the user-credentials schema (no accessToken / refreshToken: the service fell
     back to the tenant's userId-null client-config row) counts as no credentials → reauth_required, never
     treated as tokens. If the row stores an email that matches no active channel (that mailbox was
     disconnected while an older one stays connected), the token belongs to no usable channel →
     reauth_required, never another mailbox's channel. Only a user-credentials row without a stored email
     falls back to the most recently connected active channel. GET status reports the chosen mailbox as
     `channel`. Gates, in order:
       customers service not registered (tryResolve → undefined) → 409 { code: 'crm_unavailable' } (checked first)
       flag off for the selected organization (client config) → 409 { code: 'contacts_import_disabled' } (needs no
                         channel, so a user is never told to connect a mailbox for a disabled feature)
       none            → 409 { code: 'channel_not_connected' }
       channel.organizationId is null (connected without an organization: no home organization, or a super-admin with All organizations selected) →
                         409 { code: 'channel_without_organization' } (CRM records need an organization)
       channel.organizationId ≠ the selected organization → 409 { code: 'channel_in_other_organization',
                         organizationId } ("Your mailbox is connected in another organization; switch to it to import")
       channel.status = 'requires_reauth' → 409 { code: 'reauth_required' } (before any Graph call)
       scope missing   → 409 { code: 'contacts_scope_missing' }  (only when a stored granted-scope list exists and
                         lacks Contacts.Read after normalization; without a stored list the Graph call decides:
                         the resource origin `new URL(resolveGraphBaseUrl()).origin + '/'` is stripped (the inverse of `buildGraphScopes`, which prepends it), and names compare
                         case-insensitively, so Entra's short-name echo and the requested URI list both work;
                         a later Graph 403 is still authoritative)
     resolve credentials exactly as the hub workers do (workers/poll-channel.ts): integrationCredentialsService
       .resolve with scope { tenantId, organizationId: channel.organizationId ?? tenantId, userId: channel.userId }
       (the hub's own fallback, matching where the OAuth callback stored the row), and pass
       the same scope to refreshCredentialsIfNeeded, so rotated tokens are saved to that same row and no second
       per-user row is inserted; refreshCredentialsIfNeeded (it never throws; it returns the old
       credentials on failure); a Graph 401 triggers one refreshCredentialsIfNeeded({ force: true }) and one
       retry, as workers/poll-channel.ts does; still 401 → 409 { code: 'reauth_required' }
       (channel status is left to the hub's poller)
  2. Graph: GET /me/contacts?$select=<fields>&$orderby=displayName&$top=<pageSize+1>&$skip=<cursor.offset>
       request-path retry profile: 10 s timeout, no retry, never sleeps on Retry-After
       403 ErrorAccessDenied → 409 contacts_scope_missing; 429/5xx/timeout → 503 { code: 'provider_unavailable', retryAfterMs? }
  3. batched reads (no per-row queries):
       links  = Ms365ContactImportLink where (tenant, org, user_id, graph_contact_id IN page ids)
       match  = customerContactMatchService.matchContacts(candidates, scope, { excludeDomains })
                (excludeDomains: the domains of all the user's connected mailboxes, see Matching rules)
       live   = customerContactMatchService.filterLivePersonIds(link person ids, scope)
  4. classify each row → { state: 'new' | 'existing' | 'imported', company decision default }, first match wins:
       'imported' (a done link whose person is live), then 'existing' (a live person matches by email), then
       'new'; pendingLink is reported next to whichever state applies, except for a link whose import row is
       queued or running and not dead by the reconciliation rules (the caller's own import still at work)
  response: Cache-Control: no-store
```

Expected cost per request: 1 channel read, 1 read of the caller's active import row (partial unique index; for the `pendingLink` exception), 1–2 client-config reads (organization row, then organization-agnostic), 1 `customer_settings` read (free-mail policy), 1 credentials read (+1 write only when the token is refreshed), 1 Graph call, 1 link read, 1–2 statements for the people match (hash arm, plaintext arm when something is unresolved; the bounded fallback window is loaded once per session), 2 for the company match (hash and plaintext arms, both run with `allMatches`; 0 without a business domain), 1 for live-id verification, and 1 batched company/person display-name read. Add the per-session fallback-window loads (companies always; people only where `primary_email` is encrypted) and count the display-name read as two (people, companies): about 15–17 statements and no N+1. Page size is capped at 100.

**Decryption budget.** The dominant cost is the blind-index helpers' bounded fallback arm, which decrypts the newest 500 people (and, for companies, 500 company profiles) whenever an input stays unresolved. Most contacts are new, so that is the normal case. The match service therefore works through a **match session**:
- It calls the helpers with the fallback arm disabled (`{ fallback: 'skip' }`, an additive option next to `allMatches`, BC category 3).
- It loads each fallback window at most once per session, lazily. The companies window loads on the first `matchContacts` call with a business domain, whether or not the indexed arms resolved it (so `allMatches` also sees older unhashed rows next to a hashed hit); the people window loads on the first call that leaves an email unresolved, because a person matches at most once per address. The companies window loads also where `domain` is not encrypted, because it is what normalizes the stored side (URL-shaped or untrimmed values, which the exact plaintext arm misses); the people window loads only where `primary_email` is encrypted for the scope, because the plaintext arm already compares `lower(btrim(primary_email))`, keeping the decrypted id ↔ value pairs in memory only, and runs the in-memory comparison itself. Stored company `domain` is free text (`clearableDomainSchema`: trimmed, up to 200 characters), so the comparison normalizes the **stored** side too: take the host when the value is URL-shaped (`https://acme.com/x` → `acme.com`, kept in the form it was written in, Unicode or punycode, like email domains), strip trailing dots, then run `normalizeDomains([host])` from #10302 (lowercase, leading `@` and `www.` stripped), so the session always matches at least what the helper's own fallback matches, and compare with the normalized email domain. With `allMatches`, once the window is loaded every business domain is compared against it, including domains an indexed arm already resolved, at no extra statement, so an older unhashed company inside the window is listed next to a newer hashed one.
- The fetch route opens one session per request: at most about 1,000 row decryptions per page, the same order as today's `findPeopleByAddresses` on an email-linking call.
- The worker opens one session per job and reuses the windows for every item, so that is at most about 1,000 decryptions per job, not per item; each item's re-match then costs 2–4 statements: the hash arm uses the `*_hash` indexes, and the plaintext arm filters on `lower(btrim(primary_email | domain))`, which no index covers, so it is an organization-scoped scan of `customer_entities` (people) or `customer_companies` (companies). A 500-item job therefore runs about 1,000 organization-scoped scans; that is accepted at CRM table sizes, and expression indexes on `(tenant_id, organization_id, lower(btrim(...)))` are the follow-up if profiling shows the scans matter.
- Rows created during the job carry hashes only when the organization's persisted encryption map already has the blind-index `hashField` (the blind-index spec's map reconciliation). They are also missing from the window decrypted at job start. So the session keeps a **memo** of everything the job created: normalized email → person id, domain → company id. The memo is consulted before the helpers, which makes two contacts sharing a new email or domain in one job resolve to one record, reconciled map or not. Records that other users' concurrent imports or manual creates commit during the job are seen by the per-item re-match through the hash and plaintext arms; on an organization whose map lacks the `hashField` they can be missed, which is part of the accepted cross-user race (D10).

The Risks section records this as a performance risk.

### Matching rules (`customerContactMatchService.matchContacts`)

Input: up to 100 candidates `{ key: string, emails: string[] }`. The scope is `{ tenantId, organizationId }`.

1. **Normalize emails** with `normalizeAddresses` (trim, lowercase, deduplicate). Only the first 20 raw entries are read and entries longer than 320 characters are dropped before normalizing, so provider data cannot make normalization expensive; up to 5 emails per candidate are considered.
2. **Existing people**: a single `findPeopleByAddresses(em, allEmails, tenantId, organizationId, { fallback: 'skip' })` call (the session runs its own fallback window), which resolves at most one person per address. Candidates are joined back by email. A candidate with any matching live person is `existing`, and the service returns the distinct matched people (at most 5) as `{ entityId, displayName, email, source, createdAt }` (the service contract below). The `GET contacts` route projects them to `{ entityId, displayName, email }`, so `source` and `createdAt` never reach the browser.
3. **Business domains**: for each email in order, take the part after `@`, strip trailing dots and any leading `www.` labels, normalize it with `normalizeDomains` (a result longer than 200 characters counts as invalid), and drop free-mail domains using the organization's effective policy. Per email, the free-mail check runs before the `excludeDomains` check, so a domain on both lists counts as `free_mail`. The caller may pass `excludeDomains` (the provider passes the domains of all the importer's connected mailboxes; sister domains of a multi-domain Microsoft 365 tenant that the user has no mailbox on are not known and stay suggestible, a documented residual), so colleagues are never offered "Create company <own domain>"; such a contact gets `none` with reason `own_domain`. `excludeDomains` is normalized with `normalizeDomains` like the email domains. When a candidate has no business domain, the reason is the highest-priority one among all its emails: `own_domain`, then `free_mail`, then `invalid_domain`; `no_email` only when it has no email at all (unit case with mixed emails). A domain counts as free-mail when it equals a listed entry or ends with `.` + a listed entry. The first remaining domain is the candidate's **business domain**.
4. **Company suggestion**: a single `findCompaniesByDomains(em, allBusinessDomains, tenantId, organizationId, { allMatches: true, limitPerDomain: 5, fallback: 'skip' })` call. The caller cannot pass `'www.' + d` itself, because the helper's `normalizeDomains` strips a leading `www.` and de-duplicates, so the variant would collapse back to `d` before hashing. The blind-index write side, however, hashes the stored value only lowercased and trimmed, and companies are often saved as `www.acme.com`. The helper therefore expands variants itself: in [open-mercato/open-mercato#10302](https://github.com/open-mercato/open-mercato/pull/10302) `findCompaniesByDomains` passes `variants: d, www.d, @d, @www.d` to the shared blind-index matcher, so the hash arm builds candidates for each variant, the plaintext arm matches them, and results are folded back to `d`. Phase 1 relies on that and keeps it covered by its own tests. The caller passes plain domains. The blind-index spec defines the helper as returning one `{ id, domain }` per domain. Phase 1 adds the optional options argument (additive, BC category 3): with `allMatches`, the hash and plaintext arms both run for every input, and every arm that runs keeps all live matches per domain instead of the first; results are merged by id, ordered by the company profile's own `createdAt` ascending (already loaded, and the column the fallback arm orders by; the helper's `Candidates` type gains an optional `createdAt` accessor), and capped per domain. Each indexed arm reads at most 500 rows (`MATCH_CANDIDATE_LIMIT`) per call, shared by all domains of the call, oldest first, so a user who can create companies cannot make a lookup decrypt an unbounded number of rows. When the domains of one call match more companies than that, only the oldest rows are read, so a domain can miss newer companies (they are still found by the session's fallback window when they are among the organization's 500 newest), and hitting the cap logs a rate-limited warning. Without the option the helper keeps #10302's short-circuit, and its arm-ordering tests stay valid unchanged. The bounded fallback still runs only for inputs that neither indexed arm resolved, so the statement count stays ≤ 3 and the decryption budget is unchanged. In an encrypted organization whose `lookup-hashes:backfill` has not finished, an older unhashed company outside the fallback window can still be missed while a newer hashed one is found, so the list and its default are complete only after the backfill (Risks → Decryption cost of matching). The option is added to the helper that [open-mercato/open-mercato#10302](https://github.com/open-mercato/open-mercato/pull/10302) shipped (its signature there is `(em, domains, tenantId, organizationId)`, with no options); the Phase 1 PR records the coordination in that spec's changelog. The session's own fallback scan counts rows that `looksLikeEncryptedPayload` still flags after decryption and emits the blind-index spec's undecryptable-candidates warning, so a decrypt failure is never reported as a clean miss. It also emits the same two rate-limited warnings as the helper's arm 4 (blind-index spec → Observability, through a shared helper exported with it), so the inert-index signal survives `fallback: 'skip'`.
   - One or more live companies have the domain → `{ type: 'existing', domain, companies }`. Up to 5 companies are returned, oldest first (by the owning entity's `created_at`, read with the live-id check, so remembered, indexed and window hits are ordered together), and the first one is the default.
   - None do → `{ type: 'new', domain }`.
   - No business domain → `{ type: 'none', reason: 'free_mail' | 'no_email' | 'invalid_domain' | 'own_domain' }`.
   - Exact domain only: `mail.acme.com` does not match `acme.com` (Low; parent-domain matching needs a public-suffix list and is deferred).
5. **Display names** for matched people and companies are read with `findWithDecryption`, batched by id.

**Service contract** (`customerContactMatchService`, shipped complete in Phase 1, BC category 9):

```ts
type ContactMatchScope = { tenantId: string, organizationId: string }
type MatchCandidate = { key: string, emails: string[] }
type MatchResult = {
  key: string                                     // echoes the candidate key
  state: 'new' | 'existing'
  existingPeople: Array<{ entityId: string, displayName: string, email: string, source: string | null, createdAt: string }>
  company:
    | { type: 'existing', domain: string, companies: Array<{ entityId: string, displayName: string }> }
    | { type: 'new', domain: string }
    | { type: 'none', reason: 'free_mail' | 'no_email' | 'invalid_domain' | 'own_domain' }
}
interface CustomerContactMatchService {
  createMatchSession(scope: ContactMatchScope, options?: { em?: EntityManager, excludeDomains?: string[] }): {
    matchContacts(candidates: MatchCandidate[]): Promise<MatchResult[]>   // ≤ 100 candidates per call
    rememberPerson(email: string, entityId: string): void                // memo of records created by the caller
    rememberCompany(domain: string, entityId: string): void
  }
  matchContacts(candidates: MatchCandidate[], scope: ContactMatchScope, options?: { em?: EntityManager, excludeDomains?: string[] }): Promise<MatchResult[]>  // one-shot session
  filterLivePersonIds(ids: string[], scope: ContactMatchScope, options?: { em?: EntityManager }): Promise<string[]>
  describePeople(ids: string[], scope: ContactMatchScope, options?: { em?: EntityManager }): Promise<Array<{ entityId: string, source: string | null, createdAt: string }>>  // live people only
  filterLiveCompanyIds(ids: string[], scope: ContactMatchScope, options?: { em?: EntityManager }): Promise<string[]>
}
```

The fetch route uses the one-shot `matchContacts` (one session per request). The worker opens one session per job and calls `rememberPerson` / `rememberCompany` after each create. Every method takes an optional `em` (default: a fork of the request/worker `em`), so callers control the connection. A session uses its `em` only as the source to fork from: each `matchContacts` call reads through a fresh fork, so a long worker session never serves a deleted or stale row from an identity map (unit test: a person deleted between two calls of one session is no longer matched). `filterLivePersonIds` and `filterLiveCompanyIds` return the subset that still exists as a person (respectively a company) with `deleted_at IS NULL`, using one `findWithDecryption` each. Reads go through the decryption helpers only (lesson `integration-packages-must-use-decryption-aware-find.md`). The service never writes.

### Import flow

```
POST /api/channel_ms365/contacts/imports   { items: [...≤500] }
  same access checks as fetch; runRouteMutationGuards(resourceKind 'channel_ms365.contact_import', operation 'create')
  reconcile the caller's non-terminal rows (see "Import row lifecycle"), then
  409 { code: 'import_in_progress' } if the caller still has an active one
  per-item validation (zod); company 'create' requires customers.companies.manage (else 403 for that request)
  1. insert Ms365ContactImport through the ORM (em.create + flush, so TenantEncryptionSubscriber encrypts
     request_items; status queued) and commit
       unique violation (concurrent POST by the same user) → 409 import_in_progress, nothing else created
  2. progressService.createJob({ jobType: 'channel_ms365.contacts_import', name: t('channel_ms365.contactsImport.jobName')
     ("Microsoft 365 contacts import", no personal data; resolved in the importer's request locale, so other
     members of the organization see it in that language, which is accepted), totalCount, cancellable: true,
     meta: { phase: 'queued', importId } }, progressCtx); store progress_job_id
       createJob throws, or storing progress_job_id throws → mark the row failed ('progress_unavailable',
       request_items := null), failJob when a job was created, 503
     every progress call in the route, the worker and reconciliation is skipped when progress_job_id is null
  3. enqueue { importId, scope: { tenantId, organizationId, userId } }  — ids only, no personal data
       enqueue throws → mark the row failed ('enqueue_failed', request_items := null) WHERE status = 'queued',
       then failJob, 503; when that UPDATE matches no row (the publish actually succeeded and a worker took the
       lease), return 202 as usual
  4. best-effort retention schedule upsert (see Retention): schedulerService.exists(id), +1 register only the first time
     (no direct access to the scheduler's tables);
     errors are reported, never returned
  → 202 { importId, progressJobId }   (progress MUST rule 2: the top bar tracks the job from the start)
  progressCtx (every progress call, route and worker) = { tenantId, organizationId, userId: importer's user id },
     so startedByUserId is the importer and the top bar's owner-cancel policy applies to them; DELETE imports/:id
     passes the caller's auth.sub as userId instead (same scope), so an administrator's cancel is attributed to them

worker channel-ms365-contacts-import (concurrency from OM_CHANNEL_MS365_CONTACTS_IMPORT_CONCURRENCY, default 4;
  maxStalledCount 1; the queue keeps the default 3 attempts with backoff (BullMQ; the local strategy has a fixed
  3). Only an error raised before or while taking the lease (lease UPDATE, DI resolution, connection budget)
  reaches the queue and is retried; after the lease every error is handled and not rethrown, except when the
  terminal row write itself did not commit (see the end of this flow), and a retried or
  re-run delivery against a terminal or leased row is a no-op, so retries are harmless. The local strategy runs
  jobs one at a time, has no stall detection, and re-runs an in-flight job when its worker restarts; that re-run
  takes the same lease path as a stalled redelivery)
  metadata.onJobAbandoned (BullMQ only, and only for stall-limit abandonment — 'job stalled / started more than
  allowable limit'; it does not fire when attempts are exhausted, and the local strategy never calls it):
  idempotent; it reads importId and scope from the queue envelope (payload.payload.{importId, scope}, as the
  data_sync hook does) and ignores an envelope it cannot parse. Its rules: a cancel
  request → cancelled; a queued row → failed/abandoned (its job will never run); a running row refreshed less
  than 5 minutes ago → one re-check enqueue (a later delivery takes it over after 45 s without keepalive);
  older → failed/abandoned; each write is the usual compare-and-set and closes the job. A delivery that exhausts its attempts before taking the lease leaves
  a queued row; that case is in Risks → Import blocked by a stuck job
  identity: tenant, organization and importer user id are read from the import row (trusted persisted state),
     never from the queue payload; the payload only locates the row
  attemptId := random UUID
  ACQUIRE the row lease — one conditional UPDATE:
     SET status='running', attempt_id=:attemptId, updated_at=now()
     WHERE id=:importId AND tenant/org match (the payload's scope only locates the row; identity is the row's)
       AND ((status='queued' AND created_at >= now() - interval '24 hours')
            OR (status='running' AND updated_at < now() - interval '45 seconds'
                                 AND updated_at >= now() - interval '5 minutes'))
     0 rows, row queued for more than 24 hours, or running with updated_at older than 5 minutes (both
       already dead by the reconciliation rule) →
       run the reconciliation compare-and-set for this row (abandoned, or cancelled when cancel was requested)
       and exit, so no delivery ever resumes a row that GET status may already report as failed
     0 rows, row missing or terminal → exit
     0 rows, row running under a live attempt (a stalled-job redelivery while the first attempt still runs):
       unless the payload is already a re-check, enqueue ONE re-check { …payload, recheck: true } with
       delayMs 60 000 and exit. A re-check delivery never re-enqueues: it either takes over a dead attempt
       (no keepalive for 45 s) or exits. If the delayed enqueue fails (e.g. a driver without delayed
       delivery), the failure is logged and reported; reconciliation then fails the row after 5 minutes.
       This is a single bounded re-check, not a polling loop.
  right after the lease: if the row's cancel_requested_at is set or the ProgressJob is cancelled or has
     cancelRequestedAt (a top-bar cancel while queued) → row cancelled + request_items := null, markCancelled,
     exit — before the purge, the gates and the match session, so row and job agree
  load the row: findOneWithDecryption(em, Ms365ContactImport, { id, tenantId, organizationId }, undefined, scope)
     request_items arrives as a decrypted string on encrypted tenants (jsonb fields are not parsed back):
     items := typeof v === 'string' ? parseDecryptedFieldValue(v) : v, then re-validated with the zod item schema
     items whose index already has a result entry are skipped (resume after a takeover; keyed on the item's
     index in request_items; result entries carry no Graph contact id)
  progressService.startJob unconditionally (the lease guarantees the row is not terminal; START_FROM_STATUSES
     moves a pending or failed job, such as a stale-swept one, to running), then updateProgress meta { phase: 'importing' }
  keepalive every 15 s while the job runs, on a forked EntityManager outside any item transaction (as
     touchJobHeartbeat does), so an open item transaction never delays it: first
     UPDATE … SET updated_at=now() WHERE id=:importId AND attempt_id=:attemptId AND status='running'
       RETURNING cancel_requested_at
     the attempt stops renewing once cancel_requested_at is older than 45 s (an item hung in a command must not
       keep a cancelled row alive; the dead-attempt rules then apply)
     then progressService.touchJobHeartbeat?.(jobId, ctx) only when that UPDATE returned a row, so an attempt
       that lost its lease never revives a job that reconciliation or the sweep closed
     0 rows → this attempt lost the lease: stop after the current item, write nothing more, and make no
       completeJob / failJob / markCancelled call (only the attempt whose own row compare-and-set affected a row
       closes the job)
  retention purge for this organization on every import, after the keepalive has started (at most 2 batches of
     ≤ 500 per kind, ids frozen in a MATERIALIZED CTE per lesson materialize-locking-prune-batches.md; same rules
     as the retention worker: abandonment compare-and-sets for the organization's stale non-terminal rows,
     terminal rows older than 180 days, pending links older than 30 days)
  CRM check before the RBAC re-check: customerContactMatchService (tryResolve) or the customers commands not
     registered → job failed 'crm_unavailable' (with customers disabled the registry also strips customers.*
     grants, so checking RBAC first would misreport it as 'permission_revoked')
  re-check the importer: user exists and is not soft-deleted, and
     rbacService.userHasAllFeaturesWithEntityManager(em, userId, required, { tenantId, organizationId }) — reads the
     ACL from the database, bypassing the per-process ACL cache (5-minute TTL), as the deferred re-authorization in
     auth/lib/commandReplay.ts and audit_logs/lib/replayAuthorization.ts does; wildcard-, super-admin-
     and organization-access-aware — where required = channel_ms365.contacts.import, customers.people.manage,
     plus customers.companies.manage when any item creates a company. Failure → job failed 'permission_revoked'
  re-check access (contacts-access, worker retry profile; a Graph 401 triggers one forced refresh, see Fetch flow).
     The resolved channel must be the row's channel_id; if the user connected a different mailbox since the
     POST, the job fails with 'channel_changed' (i18n code) instead of reading contact ids from another mailbox.
     Gate failures end the job before any item, as job-level errors with the gate code: channel gone →
     'channel_not_connected', flag switched off by an administrator → 'contacts_import_disabled' (switching the
     flag off therefore stops queued imports), scope removed → 'contacts_scope_missing', still 401 →
     'reauth_required'
  open a match session (start-of-job fallback windows + memo, see Decryption budget); window hits are
     confirmed live with filterLivePersonIds / filterLiveCompanyIds before they decide an item, and each
     re-match reads committed data through a fresh fork, so a long job never acts on a deleted row (a person whose email changed after the window loaded is the race accepted in D10)
  for each item:
     stop if progressService.isCancellationRequested(jobId, tenantId, organizationId) or the row's
       cancel_requested_at is set → cancelled
     stop if the lease was lost (checked again right before (c), (d) and (e) with one indexed
       SELECT … WHERE id=:importId AND attempt_id=:attemptId AND status='running'; every lease predicate in
       contact-import-store.ts, including (c) and (f), carries the same status='running' condition, and the
       abandon/cancel compare-and-sets also set attempt_id := NULL, so a paused attempt that lost the lease
       cannot run a command after a takeover)
     re-read the row's channel (one point read by channel_id): deleted_at set, is_active false or
       credentials_ref null (the mailbox was deleted or disconnected while the job ran) → job failed
       'channel_not_connected' before the item
     resolve the credentials as in the fetch flow; when they store an email that differs, case-insensitively,
       from the channel's externalIdentifier (the user connected another mailbox while the job ran, so the shared
       per-user row now holds that mailbox's token) → job failed 'channel_changed' before the refresh and the item
     refreshCredentialsIfNeeded before the item (a no-op outside its refresh window, so a long throttled job
       never outlives its access token)
     GET /me/contacts/{id}?$select=...           worker retry profile (Retry-After honoured up to 120 s); before (a),
                                                 so no pending link exists yet:
                                                 404 → outcome skipped_not_found
                                                 401 → one forced refresh and one retry; still 401 → job-level
                                                       'reauth_required'
                                                 403 ErrorAccessDenied → job-level 'contacts_scope_missing'
                                                 429 / 5xx / timeout after the retries → outcome failed with code
                                                       'provider_unavailable'; the job continues, except that
                                                       after 3 consecutive such items it stops with job-level
                                                       'provider_unavailable' (remaining items unprocessed, as on
                                                       cancel), so an outage never holds a worker slot for hours
     map → person input (contact-mapping)        unmappable → failed with code 'name_missing' (or another mapping code)

     (a) LINK CHECK (link for user + contactId):
           state 'done' and person live           → skipped_imported
           state 'done' and person gone           → treat as absent (the row is overwritten by the pending upsert in (c))
           state 'pending' (a crash left it; see Crash window):
              contact's email matches a person    → decide from that person (source and created_at
                                                    read through customerContactMatchService.describePeople,
                                                    never from the customers tables directly); outcome 'created'
                                                    with code 'recovered', completed through (f) — one attempt-conditional transaction that sets the link
                                                    'done', appends the result and updates the counts (counted in createdCount, listed under
                                                    Open imported people) only when the person's source is
                                                    'ms365_contacts', no other user's 'done' link points at
                                                    that person (a colleague's import of the same email), and
                                                    it was created after the pending
                                                     state was written (the link's updated_at, written with the app
                                                     clock like the person's created_at, so both share one clock); otherwise
                                                    'skipped_existing', and then the pending link is deleted in the
                                                    same attempt-conditional transaction that appends the result, so a person this import did not create is never shown
                                                    as imported
              no email match and the item is not
              confirmNoDuplicate, or the pending
              link's import_id is this import     → failed 'possible_duplicate'
              otherwise                           → continue (the user confirmed in the result panel; a pending
                                                    link left by this same import, e.g. by a lost-lease attempt,
                                                    is never bypassed)
     (b) RE-MATCH, immediately before the creates (session memo first, then committed data):
           existing person by email                → skipped_existing (person id recorded)
         COMPANY CHECKS, read-only and before any link is written, so a failure here leaves no pending link:
                   link → filterLiveCompanyIds, gone → failed with code 'company_gone'
                   create → the re-read contact's business domains no longer include the reviewed domain
                              (item.company.domain; email changed, now free-mail, own domain, or another
                              business domain) → failed with code 'company_domain_missing', so the worker never
                              creates a company for a domain the user did not review
                            a company with that domain exists now (memo or committed) → link it (companyOutcome 'reused')
     (c) PENDING LINK — own short transaction, conditional on the row still having attempt_id = :attemptId:
         upsert the link as state 'pending', person/company ids null, import_id = this import
     (d) COMPANY:  create (not reused) → commandBus customers.companies.create { tenantId, organizationId,
                              displayName, domain, ownerUserId, source: 'ms365_contacts' (as for people; the
                              command's dictionary side effect, if any, is the same as for manual creates) }
                   link, reused or none → no command
     (e) PERSON:   commandBus customers.people.create { tenantId, organizationId (from the import row, never the
                   request), firstName, lastName, displayName, primaryEmail,
                   primaryPhone?, jobTitle?, department?, companyEntityId?, ownerUserId? (the row's user_id),
                   source: 'ms365_contacts' }
         command ctx: built with buildTrustedCommandContext({ tenantId, organizationId, actorType: 'system',
                        reason: 'channel_ms365.contacts_import' }) from @open-mercato/shared/lib/commands/
                        trusted-context (it does no authorization; the RBAC re-check above stays), plus
                        container, syncOrigin and auditCorrelation; the resulting shape is
                      { auth: null, systemActor: true,
                        organizationScope: { tenantId, selectedId: organizationId, filterIds: [organizationId],
                                             allowedIds: [organizationId] }  (tenantId set, so ensureTenantScope
                                             checks the tenant even without auth),
                        selectedOrganizationId,
                        organizationIds: [organizationId], syncOrigin: 'channel_ms365_contacts',
                        auditCorrelation: { importId } }
         commandBus.execute(commandId, { input, ctx, metadata: auditMetadata }) — the auditMetadata that
         buildTrustedCommandContext returns (reason, 'system:trusted-context' marker) reaches the action log;
         ctx.auditCorrelation already carries importId (CommandLogMetadata has no importId field)
         record created ids in the session memo
     (f) FINALIZE — one transaction, conditional on attempt_id = :attemptId: lock the import row
         (SELECT … FOR UPDATE); if filterLivePersonIds no longer returns the person (deleted between (e) and
         (f), after the deletion subscriber ran), delete the link instead of completing it and append outcome
         'created' without personEntityId (counted in created_count, so processedCount and the resume key stay
         exact); otherwise set the
         link to state 'done' with person/company ids, append the result entry, update counts
     a command REJECTED in (d) or (e) (CrudHttpError, a command interceptor's 4xx rejection, zod or scope
         error: the command rolled back, so nothing was committed for that record): delete the pending link
         in its own transaction (conditional on attempt_id); outcome 'failed' with a fixed worker code (other 4xx or zod →
         'command_validation_failed', 403 → 'command_forbidden', 404 (e.g. requireCompany on a company
          deleted after the company checks) → 'company_gone'; the command's English message is never
         stored), plus companyEntityId / companyOutcome when (d) created or reused a company, so the panel
         links it
     any other error from (d)/(e), or an error after (d)/(e) committed and before (f) committed: the outcome is
         unknown, so the link stays 'pending'; the item's outcome is 'failed' with code 'finalize_failed', and
         any created ids are logged (ids only). 'pending' therefore always means "outcome unknown".
     every outcome that does not pass through (f) (skipped_*, failed with a mapping or company code, a rejected command,
       finalize_failed, possible_duplicate) is persisted as the item finishes: one UPDATE conditional on
       attempt_id = :attemptId and status = 'running' appends the result entry and updates skipped_count /
       failed_count, so a takeover resumes after it and the counts on the row stay exact
     progressService.incrementProgress only when the item's own attempt-conditional write ((f) or the
       outcome UPDATE above) affected a row, so a lost-lease attempt never revives or double-counts the job;
       after a takeover the new attempt first sets processedCount to the length of result_items with
       updateProgress
  finalize the job: row status completed + request_items := null, then completeJob({ resultSummary: counts })
  every job-level failure write (gates, permission_revoked, unexpected errors) lets cancellation win: when the
     row's cancel_requested_at or the job's cancelRequestedAt is set, the row becomes cancelled and markCancelled
     is called instead of failed / failJob, so a cancel that arrives just after the lease never leaves the row
     failed and the job cancelled
  unexpected job-level error: row status failed (error_code 'internal_error') + request_items := null, then failJob; logged and
     reported (reportError) but not rethrown, so the queue never retries a job whose input was cleared; when
     the terminal row write itself did not commit, the error is rethrown, so the queue retry reaches the row
     through the lease path (takeover after 45 s) and resumes the remaining items
```

No lock is held while the customers commands run, and imports are **not** serialized across users (D10). Each command commits in its own transaction, as it always does. Within one job the items run one after another, and the re-match (b) runs immediately before each create, so a job never duplicates its own records (the memo covers records it created that hashes cannot find yet). Two users importing the same new customer in the same seconds can still both create it; that race is accepted, as it is for manual creates and the Excel import (Risks → "Duplicate people or companies from concurrent imports"). Per-organization serialization is a documented follow-up if duplicates are observed in practice.

**Crash window.** If the process dies between (c) and (f), the person (and maybe the company) may exist, and the link stays `pending`. The pending link is kept for 30 days (then the retention job deletes it, see Retention). When the same contact is processed again, whether by the resumed job (lease takeover after 45 s without keepalive) or by any later import:
- a contact **with** an email is resolved through the recovery checks in (a): `created` with code `recovered` when the person matches them, otherwise `skipped_existing`;
- a contact **without** an email is reported as `possible_duplicate` and never re-created silently. In the review table the row keeps its `pendingLink` warning and offers an *Import anyway* toggle, which sends the row (with its current decisions) with `confirmNoDuplicate: true` in the normal selection flow;
- a contact **with** an email and no match (the crash came before (e) committed) is also reported as `possible_duplicate`. This is conservative: the review table offers the same *Import anyway* toggle. It needs the outcome of an item's commands to be unknown: a process crash, or any error that is not a command rejection (a connection reset or a serialization failure before commit, recorded as `finalize_failed`), so it is uncommon.

### Import row lifecycle

| Status | Entered when | Leaves when |
|---|---|---|
| `queued` | `POST imports` commits the row (step 1) | worker acquires the lease → `running`; progress or enqueue fails → `failed` (`progress_unavailable` / `enqueue_failed`); the owner or a `channel_ms365.configure` holder cancels (`DELETE imports/:id`) → `cancelled`; reconciliation → `failed` (`abandoned`) or `cancelled` (`DELETE imports/:id` always yields `cancelled` for its target) |
| `running` | worker acquires the lease (`attempt_id` set) | all items processed → `completed`; cancellation (`DELETE imports/:id` or the progress cancel action) → `cancelled`; job-level error (including the access gates) → `failed`; reconciliation → `failed` (`abandoned`), or `cancelled` when `cancel_requested_at` or the job's `cancelRequestedAt` is set |
| `completed`, `failed`, `cancelled` | — | terminal; `request_items` is `null` |

The worker writes the row's terminal status first and then calls `completeJob` / `markCancelled` / `failJob`. If the second call fails (reported), the stale sweep later marks the job `failed` with its stale prefix. Nothing re-closes it: the page and `GET status` never treat a stale-prefixed failure as final and show the row's `effectiveStatus`, so the user always sees the row's outcome; only the top bar can show such a job as failed (Risks → Operational detection).

**Reconciliation** decides when a non-terminal row is dead. It looks at the import row's status, `created_at` (queued bound), `updated_at` (running bound; the running worker's keepalive refreshes it every 15 s) and cancel signals (`cancel_requested_at`, the job's `cancelRequestedAt` or `cancelled` status); a stale-swept job alone is never a signal. Without it, a dead worker would leave the user locked out of imports by `409 import_in_progress`.
- **Abandoned**: a `running` row whose `updated_at` is older than 5 minutes (20 missed keepalives), or a `queued` row whose `created_at` is older than 24 hours, on every reconciliation path (`onJobAbandoned` abandons a queued row at once, because its queue job is gone), so no import ever abandons a row whose queue job is only waiting behind a backlog; an owner who does not want to wait cancels it (the Cancel button is always shown for a queued row). It becomes `failed` with `error_code: 'abandoned'` and `request_items := null`. A worker taking over a `running` row after 45 s without keepalive (lease rule, via the one-shot re-check) happens before this 5-minute bound. The owner can cancel a queued import at any time.
- **Cancelled**: a row that reconciliation would abandon becomes `cancelled` instead of `failed` when its `cancel_requested_at` is set or its `ProgressJob` has `cancelRequestedAt` set. `cancelJob` sets that field on a running job, and on a pending job also sets `status = 'cancelled'`; the stale sweep never sets it.
- After a successful abandon or cancel compare-and-set, reconciliation closes the row's `ProgressJob` (`failJob` with `abandoned`, or `markCancelled`), best-effort and reported on failure, so the top bar does not wait for the stale sweep. A `queued` row whose `ProgressJob` is already `cancelled` (a top-bar cancel of the pending job) is reconciled to `cancelled` at once, without waiting for the queued bound.
- A job that the stale sweep marked `failed` is **not** treated as proof of death. The keepalive revives it on its next write. After an abandon, `failJob` cannot move a job the sweep already failed (`FAIL_FROM_STATUSES` is `pending | running`), so such a job keeps the sweep's message; the page already treats a stale-prefixed failure as not final and reads `effectiveStatus` from `GET imports/:id`. `markCancelled` does move a failed job, so a cancelled row's job always ends `cancelled`.
- Reconciliation **writes**, with these bounds: the owner's `POST imports` (behind its mutation guard; running 5 minutes, queued 24 hours); `DELETE imports/:id` for its target only (always `cancelled`; a running target counts as dead after 45 s without keepalive); the worker's lease path for its own row (running 5 minutes, queued 24 hours); `onJobAbandoned` (its own rules: a queued row at once, because its job will never run, and a running row after 5 minutes); and **organization-wide** in the retention worker and the bounded in-worker purge (system jobs, so the caller restriction does not apply). That last path covers rows whose owner never comes back (a crash between insert and enqueue, a lost queue job, a departed user), so `request_items` never outlives the abandonment bound by more than one retention run while the retention schedule exists (the residual without a scheduler is in Risks → Storage growth). A row abandoned this way also gets its `ProgressJob` closed best-effort. Every abandon or cancel UPDATE is a compare-and-set (`WHERE id = :id AND status = :seenStatus AND <bound column> < :cutoff`, where the bound column is `created_at` for a queued row and `updated_at` for a running row), so it never fails a row that a keepalive or a takeover has just refreshed. `GET contacts/status` and `GET imports/:id` apply the rules read-only and return an `effectiveStatus` (a `queued` row whose job is `cancelled` reads as `cancelled`), with the bounds the worker honours: 5 minutes for a `running` row (the lease never takes over an older one) and 24 hours for a `queued` row. Reads and writes use the same bounds, so a read never reports a row as failed that a delivery may still run.
- Items already imported before abandonment keep their links, so re-running the import skips them as `imported`.

### Field mapping (Graph contact → CRM)

Requested `$select`: `id, displayName, givenName, surname, emailAddresses, companyName, jobTitle, department, mobilePhone, businessPhones, categories, parentFolderId`. Every mapped value is checked in `contact-mapping.ts` against limits that mirror the customers create schema (the provider does not import customers validators, see Coupling gate; a unit test pins the mirrored limits against `personCreateSchema` and `companyCreateSchema`, so drift fails the test suite, not an import). The command still validates, and a rejection becomes the item outcome `failed` with `command_validation_failed`. An email address that the limits reject is dropped (the next valid one is used, else the contact has no email), and text values are truncated to the schema's maximum (`firstName` / `lastName` 120, person and company `displayName` 200, `jobTitle` / `department` as the schema allows). A drop or truncation adds a note to the item's result entry. Nothing else is requested, so home addresses, birthdays, notes, photos and IM handles never leave Microsoft.

| CRM field | Source | Notes |
|---|---|---|
| `firstName` | override → `givenName` → first token of `displayName` | Required by `personCreateSchema`. |
| `lastName` | override → `surname` → remaining tokens of `displayName` | Required. A row that still lacks a part is shown with an inline name editor and cannot be selected until both parts are set (`needsName: true`). |
| `displayName` | override → `firstName + ' ' + lastName`; otherwise `displayName` → `firstName + ' ' + lastName` | A name fixed in the inline editor also replaces a single-token Graph `displayName`. |
| `primaryEmail` | the email whose domain produced the company decision, else the first valid email | Other emails are only used for matching. Storing them waits for contact points. |
| `primaryPhone` | `mobilePhone` → `businessPhones[0]` | Pre-validated with `isValidPhoneNumber` from `@open-mercato/shared/lib/phone` and the schema's maximum length (50), as `personCreateSchema.primaryPhone` does; a value that fails is dropped and the outcome carries the note `phone_dropped`. Unit case: a non-parsable `businessPhones[0]`. |
| `jobTitle`, `department` | same-named Graph fields | Truncated to validator limits. |
| `companyEntityId` | company decision | Creates the primary `CustomerPersonCompanyLink` through the existing command. |
| `ownerUserId` | importer (Phase 2); policy (Phase 3) | |
| `source` | `ms365_contacts` | Free text, validated by the existing `source` rule. `customers.people.create` creates the `source` dictionary entry on the first import (Phase 2 step 9). |
| company `displayName` | the user-edited name → `companyName` → domain | |
| company `domain` | the business domain | Already normalized; capped at 200 characters like `clearableDomainSchema` (also in the POST zod schema), and a longer domain yields `none` with reason `invalid_domain`. |
| consent fields (`newsletter_opt_in`, future contact permissions) | **never written** | Imported data never becomes a permission (consent spec A2/A4). |

### Undo contract

- Each created person and company is a normal `customers.people.create` / `customers.companies.create` execution, so it gets the action-log entry those commands write. Those entries are recorded **without an actor** (`auth: null`, D8). The audit-log undo route only offers an actor's own entries to that actor, so the importer **cannot** undo individual imported records through the undo UI.
- **Reversal path.** The import result panel offers *Open imported people*, which opens the People list filtered to the created ids through the CRUD list `ids` filter, in chunks of 100. From there the user removes unwanted records with the existing people bulk delete, which is attributed to them and undoable by them. The People page does not forward `ids` from its URL today, so Phase 2 adds that as an additive query parameter (step 13). Companies created by the import are listed in the result panel with links.
- No "revert whole import" command is added. A revert would have to decide what to do with records other users have since edited or linked; the explicit bulk delete leaves that decision to the user.
- **Effect on links.** Deleting an imported person fires `customers.person.deleted`, and the subscriber hard-deletes that person's links, so the contact becomes importable again. Undoing that delete restores the person but not the link. A contact with an email is still recognised by the email match. A contact without an email could be imported a second time (Low, documented in the user guide).
- The import row is history, not a reversible business state, and is not undoable.
- Nothing is written to Outlook, so there are no external side effects to reverse.

### Commands & events

| Kind | Id | Notes |
|---|---|---|
| Command (new, Phase 1) | `customers.settings.save_free_mail_domains` | Unlike the existing settings commands, it captures the previous `free_mail_domain_overrides` (`null` included) inside `execute`, after the `SELECT … FOR UPDATE` lock, and returns it for `buildLog` and `undo` (a `prepare` read before the lock could snapshot a value a concurrent save then replaced), `captureAfter`, `buildLog` and `undo` (restores the snapshot, creating the settings row if undo runs against a row that no longer exists). Its optimistic lock is `enforceCommandOptimisticLockWithGuards` against the row locked with `SELECT … FOR UPDATE` in `freeMailDomainSettingsStore.ts` (see "Free-mail settings persistence" below), compared against the override's own `updatedAt` (stored inside the JSON), not the shared row's `updated_at`, so saving address format or sort modes concurrently never conflicts. Undo restores `additional` and `excluded` from the snapshot but writes a fresh `updatedAt`; undo to a `null` snapshot stores `{ additional: [], excluded: [], updatedAt: <fresh> }` (equivalent to defaults) rather than `null`, so a version always exists and a client that loaded a non-null version before the undo cannot overwrite after it without a conflict (a client that loaded no version sends no token; that is the accepted first-save race). |
| Command (new, Phase 3) | `channel_ms365.contact_import_policy.save` | Snapshot of the previous policy (or its absence); undo restores it; optimistic lock on the policy row's `updated_at`. |
| Commands (reused) | `customers.people.create`, `customers.companies.create` | Unchanged; executed without `transactionalEm`, so each commits in its own transaction. |
| Events (reused) | `customers.person.created`, `customers.company.created` | Emitted by the commands. |
| Event consumed | `customers.person.deleted` | `channel_ms365/subscribers/purge-links-on-person-deleted.ts`, persistent, idempotent. It reads the person id as `payload.entityId ?? payload.id` (the payload's `id` is the profile id), like `customer_accounts/subscribers/unlinkOnPersonDelete.ts`. In the event's tenant/org it **hard-deletes** links with that `person_entity_id` (one statement on `channel_ms365_contact_import_links_person_idx`). Import rows are not touched: `result_items` holds no Graph contact id, so the import history never pairs a Graph id with a person. The pairing of a Graph contact id with a person id is pseudonymous personal data, so the link may not keep it after erasure. Residual: a delete that commits between finalize's liveness check and its commit, with the subscriber running in that window, cannot see the uncommitted `done` link; the person is milliseconds old, so this is accepted, and the next import of that contact treats the link as absent ((a)) and overwrites it. |
| New events | none | Import completion is visible through the `ProgressJob` (top bar, SSE). |

---

## Data Models

### Phase 1 — `customer_settings` (customers, additive)

| Column | Type | Notes |
|---|---|---|
| `free_mail_domain_overrides` | `jsonb`, nullable | `{ "additional": string[], "excluded": string[], "updatedAt": string }`. Each list holds at most 500 entries, normalized with `normalizeDomains`. `updatedAt` is the override's own version, used for optimistic locking. `null` means defaults only. |

Effective list = (`DEFAULT_FREE_MAIL_DOMAINS` ∪ `additional`) − `excluded`. Domain names are not personal data, so the column is not encrypted.

The default list lives in `customers/lib/freeMailDomains.ts` as a frozen array. It is code, so OSS updates reach every tenant without data migrations. It includes at least: `gmail.com`, `googlemail.com`, `outlook.com`, `hotmail.com`, `hotmail.co.uk`, `live.com`, `msn.com`, `yahoo.com`, `yahoo.co.uk`, `ymail.com`, `icloud.com`, `me.com`, `mac.com`, `aol.com`, `proton.me`, `protonmail.com`, `gmx.com`, `gmx.de`, `gmx.net`, `web.de`, `mail.com`, `yandex.com`, `yandex.ru`, `mail.ru`, `zoho.com`, `wp.pl`, `onet.pl`, `onet.eu`, `op.pl`, `o2.pl`, `interia.pl`, `interia.eu`, `poczta.fm`, `tlen.pl`, `gazeta.pl`, `vp.pl`, `t-online.de`, `freenet.de`, `outlook.de`, `hotmail.de`, `live.de`, `yahoo.de`, `yahoo.es`, `hotmail.es`, `outlook.es`, `naver.com`, `daum.net`, `hanmail.net`, `qq.com`, `163.com`, `126.com`.

### Phase 2 — `Ms365ContactImport` (table `channel_ms365_contact_imports`)

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `tenant_id`, `organization_id` | uuid, required | |
| `user_id` | uuid, required | Importer; FK id to auth user, no ORM relation. |
| `channel_id` | uuid, required | FK id to `communication_channels.id`. |
| `progress_job_id` | uuid, nullable | Set by `POST imports` (step 2). `null` while step 2 runs, when `createJob` failed, or when the process died between the step-1 commit and storing the id; such a `queued` row has no job and is reconciled like any other. A job created just before such a crash is orphaned: it carries `importId` in its `meta`, so it can be traced, and the progress sweep fails it after 900 s. |
| `status` | text: `queued`, `running`, `completed`, `failed`, `cancelled` | |
| `attempt_id` | uuid, nullable | Lease owner: the worker attempt currently processing the row. |
| `cancel_requested_at` | timestamptz, nullable | Set by `DELETE imports/:id`; the worker stops at the next item. |
| `item_count` | int | |
| `request_items` | jsonb, nullable, **encrypted** | `[{ contactId, company: {...}, nameOverride?, confirmNoDuplicate? }]`. Holds user-entered names and company names, so it is encrypted. Set to `null` when the job ends. |
| `result_items` | jsonb, nullable | `[{ index, outcome, personEntityId?, companyEntityId?, companyOutcome?, code?, notes? }]`; `index` is the item's position in the request. CRM ids and codes only, never a Graph contact id (resume is keyed on `index`, and the page names rows from its own selection snapshot). Values: see "Import outcomes" below. |
| `created_count`, `skipped_count`, `failed_count` | int, default 0 | |
| `error_code` | text, nullable | Job-level failure code. |
| `created_at`, `updated_at`, `completed_at` | timestamptz | |

Indexes:
- `channel_ms365_contact_imports_user_idx (tenant_id, organization_id, user_id, created_at desc)`;
- `channel_ms365_contact_imports_retention_idx (tenant_id, organization_id, status, updated_at)`, for the retention purge;
- partial unique `channel_ms365_contact_imports_active_uq (tenant_id, organization_id, user_id) WHERE status IN ('queued','running')`. This enforces one active import per user, and a race returns `409 import_in_progress`;

**Retention**: a daily scheduled job first reconciles the organization's stale non-terminal rows (the abandonment rules in "Import row lifecycle": `failed`/`abandoned` or `cancelled`, `request_items := NULL`, job closed best-effort), then deletes terminal import rows older than 180 days, in batches of 500 per organization, each batch freezing its ids in a `MATERIALIZED` CTE (lesson `materialize-locking-prune-batches.md`); the terminal-row and link deletes are served by the retention indexes, and the queued-row reconciliation (filtered on `created_at`) scans the organization's few non-terminal rows. It runs on its own queue `channel-ms365-contacts-import-retention`, served by `channel_ms365/workers/contacts-import-retention.ts` (a module schedule may only target a worker of the same module). It is registered per organization with `schedulerService.register(...)`, resolved softly with `tryResolve(container, 'schedulerService')` because the scheduler package is optional (an upsert keyed by a deterministic schedule id that passes the scheduler validators, lesson `deterministic-schedule-ids-must-pass-scheduler-validators.md`) from `POST imports` after the row commits, best-effort: `schedulerService.exists(id)` for the deterministic schedule id, and `register` only when it is missing (`exists` also counts a schedule an administrator deleted or disabled; that administrator decision is respected, and the in-worker purge still runs on every import); any error is caught, logged and reported (`reportError`) and never fails the POST. Only organizations that have imported ever hold import rows or links, so every organization with data gets the schedule, without any operator action, setup hook or upgrade action. In addition, every import purges its organization's expired rows and links before it processes items (Import flow), which also covers organizations where the scheduler is absent or registration failed, as long as they import again. An organization that imported once, has no scheduler and never imports again keeps its rows until it does, including a stale non-terminal row's encrypted `request_items`; this is recorded as a residual in the GDPR notes. Links are kept as long as the person exists, because they are the per-user import idempotency key. `pending` links (`person_entity_id` null, so the deletion subscriber cannot see them) are crash evidence only and are deleted by the same retention job 30 days after their `updated_at`, so a Graph-id pairing does not outlive the 30-day window after a crash while the scheduler runs or the organization imports again (the worker purge runs on every import). *Import anyway* replaces a pending link when it completes.

The entity is not user-editable, so no optimistic locking is needed. It has no `deleted_at`, because rows are history (see Risks → storage growth).

#### Import outcomes

The closed set of `result_items` values. The OpenAPI schema of `GET imports/:id`, the i18n keys (`channel_ms365.contactsImport.outcomes.*`, `.codes.*`, `.companyOutcomes.*`), the result panel and the counters use this table.

| `outcome` | `code` | Counter | Meaning |
|---|---|---|---|
| `created` | — or `recovered` | `created_count` | A person was created by this import (`recovered`: completed from a pending link left by a crash) |
| `skipped_imported` | — | `skipped_count` | The contact is already linked to a live person by an earlier import |
| `skipped_existing` | — | `skipped_count` | A person with the contact's email exists (`personEntityId` set) |
| `skipped_not_found` | — | `skipped_count` | Graph returned 404 for the contact |
| `skipped_unreadable` | — | `skipped_count` | Graph refused the contact with another 4xx (not 401/403/404); the item is not retried |
| `skipped_policy` | — | `skipped_count` | Phase 3: the item violates the policy at execution time |
| `failed` | `possible_duplicate` | `failed_count` | A pending link shows an earlier attempt may have created this person; the review table shows these contacts with the `pendingLink` badge and an *Import anyway* toggle |
| `failed` | `name_missing` and other mapping codes, `company_gone`, `company_domain_missing` | `failed_count` | The item could not be mapped, or its company decision no longer applies |
| `failed` | `command_validation_failed`, `command_forbidden` | `failed_count` | A customers command rejected the input (rolled back) |
| `failed` | `provider_unavailable` | `failed_count` | Graph stayed unavailable for this item after the worker's retries |
| `failed` | `finalize_failed` | `failed_count` | The outcome is unknown after a committed command; the link stays `pending` |

`companyOutcome` is `created`, `linked` (an existing company the user chose), `reused` (a `create` decision that found a company with the domain by then) or absent (no company). Job-level codes (`permission_revoked`, `channel_changed`, gate codes including `crm_unavailable`, `provider_unavailable` (3 consecutive items failed with it: Graph throttled or down), `abandoned`, `progress_unavailable`, `enqueue_failed`, and `internal_error` for an unexpected job-level error) are the row's `error_code`, never item outcomes.

### Phase 2 — `Ms365ContactImportLink` (table `channel_ms365_contact_import_links`)

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `tenant_id`, `organization_id`, `user_id` | uuid, required | |
| `graph_contact_id` | text, required | Opaque immutable Graph id; paired with `person_entity_id` it is pseudonymous personal data (see Encryption), so the link is deleted with the person. Requests send `Prefer: IdType="ImmutableId"` as the mail client does. |
| `state` | text: `pending`, `done` | `pending` is written before the customers commands and is the crash evidence; `done` once the person exists. |
| `person_entity_id` | uuid, nullable | FK id to `customer_entities.id`; `null` only while `pending`. |
| `company_entity_id` | uuid, nullable | FK id. |
| `import_id` | uuid, required | FK id to `channel_ms365_contact_imports.id` (same module). |
| `created_at`, `updated_at` | timestamptz | No `deleted_at`: links are hard-deleted when the person is deleted. |

Indexes:
- unique `channel_ms365_contact_import_links_contact_uq (tenant_id, organization_id, user_id, graph_contact_id)`, which supports the point lookup of a page's ids;
- `channel_ms365_contact_import_links_person_idx (tenant_id, organization_id, person_entity_id)`, used by the deletion subscriber;
- partial `channel_ms365_contact_import_links_pending_idx (tenant_id, organization_id, updated_at) WHERE state = 'pending'`, for the 30-day purge.

### Encryption

- New `packages/channel-ms365/src/modules/channel_ms365/encryption.ts` exporting `defaultEncryptionMaps` with `{ entityId: 'channel_ms365:ms365_contact_import', fields: [{ field: 'request_items' }] }`. Reads go through `findOneWithDecryption(em, Ms365ContactImport, where, undefined, { tenantId, organizationId })`. Encrypted jsonb comes back as a string (the decrypt path does not parse it back), so the loader applies `parseDecryptedFieldValue` and re-validates with zod, as `messages` does for `action_data` (`resolveMessageActionData`).
- Tenant maps are read from persisted `encryption_maps`, so existing tenants would otherwise write `request_items` in plaintext. Following `packages/core/AGENTS.md` → Encryption, the Phase 2 migration that creates the table also calls `buildEncryptionMapBackfillSql({ entityId: 'channel_ms365:ms365_contact_import', fields: [{ field: 'request_items' }] })` from `@open-mercato/shared/lib/encryption/migration-backfill`. The backfill runs in the table-creating migration, whose `down()` drops the tables and deliberately leaves the map (a deviation from the "empty `down()`" shape in `packages/core/AGENTS.md` → Encryption, which applies to standalone backfill migrations), as in `communication_channels/migrations/Migration20261029120000_communication_channels.ts`. New tenants get the map through the normal seeding. No upgrade action is needed.
- `result_items`, the link table and `free_mail_domain_overrides` hold no direct personal data (no names, emails or phones) and are not encrypted. The link's Graph-id ↔ person-id pairing is pseudonymous personal data, which is why it is deleted with the person. `import_id` and `person_entity_id` are plain uuid columns without database FK constraints, because retention deletes import rows while their links stay.
- Person and company data are encrypted by the existing `customers` maps when the commands write them.

### Tenant client config (Phase 2, `ms365ClientCredentialsSchema`, additive)

`contactsImportEnabled: z.union([z.boolean(), z.string()]).optional()`, read with a helper that returns a boolean as is and parses a string with `parseBooleanWithDefault(value, false)` from `@open-mercato/shared/lib/boolean` (which accepts strings only), following `channel_apns/lib/credentials.ts`, so a `"true"` string written through `PUT /api/integrations/:id/credentials` is tolerated; a missing value means `false`. When it is `true`, `defaultScopes()` and `parseScopes()` (admin override) both append `${graphOrigin}/Contacts.Read`, but **only** on the consent path (`buildOAuthAuthorizeUrl` and the exchange's scope fallback). `refreshCredentials` keeps re-requesting the user's stored `requestedScopes` without the flag, so switching the flag on never makes an existing user's refresh ask for an unconsented scope. A unit test pins this. With the flag off, the requested scopes stay byte-identical to today, so `TC-CHANNEL-MS365-003` is unchanged. The integration definition gains a `boolean` credential field with help text naming the extra delegated permission.

### Phase 3 — `Ms365ContactImportPolicy` (table `channel_ms365_contact_import_policies`)

`module_configs` is unique per tenant, not per organization, so the per-organization policy gets its own small table:

| Column | Type | Notes |
|---|---|---|
| `id` | uuid PK | |
| `tenant_id`, `organization_id` | uuid, required | unique `(tenant_id, organization_id)` |
| `policy` | jsonb, required | validated by the schema below; no personal data, not encrypted |
| `created_at`, `updated_at` | timestamptz | `updated_at` is the optimistic-lock version |

```ts
const contactsImportPolicySchema = z.object({
  allowedFolderNames: z.array(z.string().trim().min(1).max(255)).max(50).optional(), // case-insensitive names of folders under the default Contacts folder; empty/absent = none of them
  includeDefaultFolder: z.boolean().default(true), // false restricts imports to the allowed folders only
  requiredCategories: z.array(z.string().trim().min(1).max(255)).max(20).optional(), // any-of
  businessDomainOnly: z.boolean().default(false),       // hide contacts whose company decision is 'none'
  ownerMode: z.enum(['importer', 'none']).default('importer'),
  maxItemsPerImport: z.number().int().min(1).max(500).default(500),
}).strict()
```

A missing row means the defaults.

## API Contracts

All routes export `metadata` with per-method `requireAuth` / `requireFeatures` and an `openApi` description. They validate input with zod (`.strict()`) and resolve the organization with `resolveOrganizationScopeForRequest`. When no concrete organization can be resolved (`resolveSingleOrganizationIdOrDeny` falls back to the caller's home organization `auth.orgId` when nothing is selected, so this happens only when both are empty, e.g. a super-admin on a foreign tenant with *All organizations* selected), every new route (Phase 1 and Phase 2) answers with the shared `organizationScopeRequiredResponse()` (the documented shared convention; the older sibling customers settings routes still throw `customers.errors.organization_required`, which is not drift introduced here) from `@open-mercato/shared/lib/auth/organizationScope` (`400`, code `organization_scope_required`). No route accepts `tenantId` / `organizationId` in the body.

### Phase 1 — customers

#### `GET /api/customers/settings/free-mail-domains`
- Features: `customers.settings.manage`
- Response `200`: `{ defaults: string[], additional: string[], excluded: string[], effective: string[], updatedAt: string | null }`

#### `PUT /api/customers/settings/free-mail-domains`
- Features: `customers.settings.manage`
- Optimistic lock: `buildOptimisticLockHeader(updatedAt)` header, enforced by `enforceCommandOptimisticLockWithGuards` against the locked settings row (see Free-mail settings persistence); stale → `409` with the standard conflict body
- Request: `{ additional: string[] (≤500), excluded: string[] (≤500) }`. Each entry is validated on its own before normalization (so the index in the error is the request's index; `normalizeDomains` de-duplicates and drops entries, so it is applied only after validation); an invalid entry returns `400` with field errors keyed by list and request index, carrying the translated message (`additional.3` → the `invalidDomain` text). Values in `excluded` that are not in the defaults are rejected (`excluded.n: not_a_default`).
- Executes `customers.settings.save_free_mail_domains` → `200` with the GET shape
- Mutation guards: `runRouteMutationGuards({ resourceKind: 'customers.settings', operation: 'update' })`

### Phase 2 — channel_ms365

Common error codes, returned as `409` unless stated:
- `channel_not_connected`, `channel_without_organization` (the mailbox was connected without an organization: by a user without a home organization, or by a super-admin with *All organizations* selected; the page says to remove the mailbox (Profile → Communication channels → Disconnect, which soft-deletes it) and connect it again with an organization selected, because a reconnect heals a kept channel without moving it), `channel_in_other_organization` (the caller's mailbox is bound to their home organization, which is not the organization currently selected; the body carries that `organizationId`), `contacts_import_disabled`, `contacts_scope_missing`, `reauth_required`;
- `crm_unavailable`;
- `organization_scope_required` (`400`, from `organizationScopeRequiredResponse()`; the Phase 1 free-mail route uses the same helper);
- `provider_unavailable` (`503`, with `retryAfterMs` when Graph sent `Retry-After`).

Error bodies are `{ error: <i18n-resolved message>, code }` and never include tokens or Graph response bodies. The one exception is `organization_scope_required`, whose body comes from the shared `organizationScopeRequiredResponse()` as is (same `code`, English `error`), to stay identical to other routes.

#### `GET /api/channel_ms365/contacts/status`
- Features: `channel_ms365.contacts.import` only, so the page can render its gates. The response reports the caller's customers permissions (`canViewCrm`, `canImport`, `canCreateCompanies`, wildcard-aware) and `crmAvailable`.
- Query: `summary?` (`1`): the toolbar button's read. It returns only `{ contactsImportEnabled, canConfigure }` from the client config and the caller's features, with no channel, credentials, import or Graph read, and is exempt from the Phase 3 status rate limit.
- Response `200`: `{ channel: { id, email, status } | null, contactsImportEnabled: boolean, scopeGranted: boolean, crmAvailable: boolean, canViewCrm: boolean, canImport: boolean, canCreateCompanies: boolean, canViewProgress: boolean, canConfigure: boolean, latestImport: { id, progressJobId, effectiveStatus, updatedAt } | null, gate: { code: 'channel_not_connected' | 'channel_without_organization' | 'channel_in_other_organization' | 'contacts_import_disabled' | 'contacts_scope_missing' | 'reauth_required' | 'crm_unavailable', organizationId?: string } | null, policy: { businessDomainOnly, maxItemsPerImport, folders: [{ id, displayName }] | null } }`. `policy` is present from Phase 3. `gate` is the first failing access gate, evaluated in the order of the Fetch flow's step 1 with the same codes as the `409` bodies (`null` when the page can fetch); for `channel_in_other_organization` it carries the id of the organization the mailbox is bound to (the module reads no `directory` data, so no name is returned). Status evaluates the full step-1 selection, including the credentials reads, so `reauth_required` is reported for a `requires_reauth` channel (set by the hub's credential refresh), for credentials whose email matches no active channel and for a client-config-only blob, the same step-1 gates the fetch route and the worker apply; the route itself makes no Graph call before Phase 3. `canCreateCompanies` is evaluated with wildcard-aware feature matching. `scopeGranted` is derived from the scopes Entra echoed at the last token exchange or refresh (the adapter's `refreshCredentials` overwrites `scopes` too). It gates only when such a list is stored and lacks `Contacts.Read`; credentials without a stored list are not blocked, and a Graph `403` on the contacts call is authoritative and returns `contacts_scope_missing`. `latestImport` is the caller's newest import row in the selected organization, in any status (one read on `channel_ms365_contact_imports_user_idx`): the page re-attaches to it while it is not terminal, and otherwise shows its result panel (outcomes and counts; names are not stored) with *Open imported people*, so a user who left the page during an import gets back to its results and to the reversal path in the Undo contract. `canConfigure` (wildcard-aware `channel_ms365.configure`) decides whether the `contacts_import_disabled` Alert shows the link to the integration settings.

#### Rate limiting
`GET contacts` (up to two Graph calls per page in Phase 2, up to five with the Phase 3 category fallback and policy refill, plus a bounded decrypt), `POST imports`, and from Phase 3 `GET contacts/status` (folder listing calls Graph; 60 per minute) are throttled per user with `checkRateLimit` from `@open-mercato/shared/lib/ratelimit/helpers` and the `RateLimiterService` (defaults: 30 requests per minute for `GET contacts`, so Phase 3's worst case stays at 150 Graph calls per user per minute, well under Graph's per-mailbox limits, 10 per minute for `POST imports`, overridable through `readEndpointRateLimitConfig` with the env prefixes `CHANNEL_MS365_CONTACTS_FETCH`, `CHANNEL_MS365_CONTACTS_IMPORT` and `CHANNEL_MS365_CONTACTS_STATUS`, i.e. `RATE_LIMIT_<PREFIX>_POINTS` / `_DURATION`), as the warranty-claims external routes do. Over the limit → `429` with the shared rate-limit error body.

#### `GET /api/channel_ms365/contacts`
- Features: `channel_ms365.contacts.import`, `customers.people.view`, `customers.companies.view`
- Query: `cursor?` (opaque, from a previous `nextCursor`; absent = first page), `pageSize` (1–100, default 50), `folderId?` (Phase 3, must be allowed by policy). The cursor is server-built base64url JSON `{ v: 1, offset, folderId? }` holding the **raw Graph offset** reached so far. The server validates it with zod (non-negative integer offset ≤ 100 000; a folder that matches the query) and rejects anything else with `400 invalid_cursor`. It is never a Graph `nextLink`. Because it holds the raw offset, server-side filtering (Phase 3) can consume more Graph rows than it returns without pages overlapping or skipping rows, as long as the mailbox does not change between pages. A contact added or deleted meanwhile can shift later pages by one row; reloading the review page from the start shows the current list.
- Response `200` (`Cache-Control: no-store`):
```ts
{
  items: Array<{
    contactId: string
    displayName: string | null
    givenName: string | null
    surname: string | null
    emails: string[]              // ≤ 5
    phone: string | null
    companyName: string | null
    jobTitle: string | null
    state: 'new' | 'existing' | 'imported'
    needsName: boolean
    existingPeople: Array<{ entityId: string, displayName: string, email: string }>  // state 'existing'
    importedPersonEntityId: string | null                                           // state 'imported'
    pendingLink: boolean          // a crashed earlier import left a pending link: warning badge and an "Import anyway" toggle
    company:
      | { type: 'existing', domain: string, companies: Array<{ entityId: string, displayName: string }> }
      | { type: 'new', domain: string, suggestedName: string }
      | { type: 'none', reason: 'free_mail' | 'no_email' | 'invalid_domain' | 'own_domain' }
  }>
  pageSize: number
  hasMore: boolean
  nextCursor: string | null
}
```

#### `POST /api/channel_ms365/contacts/imports`
- Features: `channel_ms365.contacts.import`, `customers.people.manage`; `customers.companies.manage` is additionally required when any item has `company.action = 'create'`
- Request:
```ts
{
  items: Array<{                                 // 1..500 (Phase 2 constant MAX_ITEMS_PER_IMPORT; the Phase 3 policy may lower it), unique contactId
    contactId: string                            // 1..512 chars, not dots only (it becomes a Graph path segment)
    company:
      | { action: 'link', companyEntityId: string /* uuid */ }
      | { action: 'create', name: string /* 1..200, trimmed */, domain: string /* the reviewed domain from company.domain, normalized server-side */ }
      | { action: 'none' }
    nameOverride?: { firstName: string, lastName: string }  // each 1..120, trimmed
    confirmNoDuplicate?: boolean                 // only from the review table's "Import anyway" toggle on a pendingLink row
  }>
}
```
- Responses:
  - `202 { importId, progressJobId }`
  - `400` validation errors
  - `403` when company creation is requested without the feature
  - `409 import_in_progress`, plus the common codes
- `link` targets are verified to be live companies in the caller's organization before enqueue; otherwise `400 items.n.company: company_not_found`.

#### `GET /api/channel_ms365/contacts/imports/:id`
- Features: `channel_ms365.contacts.import`. The row must belong to the caller (`user_id = auth.sub`) or the caller must have `channel_ms365.configure`; otherwise `404`.
- Response `200`: `{ id, status, effectiveStatus, itemCount, createdCount, skippedCount, failedCount, errorCode, effectiveErrorCode, progressJobId, createdAt, updatedAt, completedAt, results: result_items }`. `effectiveStatus` and `effectiveErrorCode` apply the reconciliation rules read-only (`effectiveErrorCode` is `'abandoned'` when they mark the row dead and `null` when they resolve it to `cancelled`, otherwise `errorCode`); `updatedAt` is informational; for a non-terminal row the response also carries `recheckAfterMs` (server-computed time until the row's abandonment bound, plus a 5 s margin), which the page uses for its one-shot re-read, so client clock skew never matters. For any caller, the owner included (an admin reads through `channel_ms365.configure`), `personEntityId` is kept only when the caller also has `customers.people.view`, and `companyEntityId` / `companyOutcome` only when they also have `customers.companies.view` (both wildcard-aware); outcome codes and counts are always returned.

#### `DELETE /api/channel_ms365/contacts/imports/:id`
- Features: `channel_ms365.contacts.import`. Same ownership rule as `GET` (owner, or `channel_ms365.configure`); otherwise `404`. `runRouteMutationGuards(resourceKind 'channel_ms365.contact_import', operation 'update')` (a state-changing cancel, which maps to `update` per `packages/core/AGENTS.md` → API Routes; the row is not deleted).
- Behaviour: the target row is never abandoned by this route, because the caller asked to cancel it (a user has at most one active row, so there is nothing else to reconcile):
  - a `queued` row becomes `cancelled` with `request_items := null` in one conditional UPDATE (`WHERE status = 'queued'`), then `markCancelled(progressJobId)`; if the UPDATE matches no row (the worker took the lease in between), the row is re-read and the `running` branch below applies; its queue delivery finds it terminal and exits;
  - a `running` row whose `updated_at` is older than 45 seconds (the takeover bound: its worker is dead) becomes `cancelled` with `request_items := null` in one compare-and-set, then `markCancelled(progressJobId)`; if the compare-and-set matches no row (a takeover refreshed it in between), the row is re-read and the next branch applies;
  - any other `running` row gets `cancel_requested_at = now()` (the UPDATE leaves `updated_at` untouched, because `updated_at` drives the lease and abandonment timing; a store unit test pins it), and `progressService.cancelJob(progressJobId)` is called when the job exists, so the top bar updates; the worker stops before the next item and writes `cancelled`;
  - a terminal row is returned unchanged.
- Response `200 { id, status, effectiveStatus }`. The import row is a job record, not a business record, so no command or undo is involved (as for other job cancellations).
- This route exists because the progress module's cancel action requires `progress.cancel`, which the default `employee` role does not have (`progress/setup.ts`), while employees are the main importers. Holders of `progress.cancel` can still cancel from the top bar; the worker honours both signals.

#### `GET/PUT /api/channel_ms365/contacts/policy` (Phase 3)
- Features: `channel_ms365.configure`. `PUT` runs `runRouteMutationGuards(resourceKind 'channel_ms365.contact_import_policy', operation 'update')` and saves through the command `channel_ms365.contact_import_policy.save` (undo restores the previous policy or its absence).
- `GET` → `200 { policy, updatedAt: string | null }`, where `policy` is `contactsImportPolicySchema` (Data Models) with defaults applied; with no row, the defaults and `updatedAt: null`.
- `PUT` body: `{ policy }` validated by `contactsImportPolicySchema` (`.strict()`), with the optimistic lock header from `updatedAt`. Errors: `400` field errors; `409` standard conflict body for a stale `updatedAt`, and for a concurrent first save that loses on the unique `(tenant_id, organization_id)` index.

### Microsoft Graph endpoints used (all `GET`, `Prefer: IdType="ImmutableId"`)

| Endpoint | Phase | Purpose |
|---|---|---|
| `/me/contacts?$select&$orderby=displayName&$top&$skip` | 2 | review page (default Contacts folder) |
| `/me/contacts/{id}?$select` | 2 | authoritative re-read during import |
| `/me/contactFolders?$select=id,displayName` (+ `/childFolders`) | 3 | folder list for the policy and picker |
| `/me/contactFolders/{id}/contacts?...` | 3 | folder-scoped review |

The base URL (`OM_CHANNEL_MS365_GRAPH_BASE_URL`) and the request helper are shared with the mail client. The extracted `graph-request.ts` takes a per-call retry profile:
- **request path** (`GET contacts`, `GET contacts/status` folder listing): 10 s timeout, no retry, never sleeps on `Retry-After`. A 429/5xx/timeout returns `503 provider_unavailable` with `retryAfterMs`.
- **worker** (`getContact`): the mail client's bounded policy (GETs retried on 429/5xx/599, `Retry-After` honoured up to 120 s), covered by the keepalive. Pagination is driven by `$skip` from the cursor's raw offset, and the server builds every URL. Graph `nextLink` values are never round-tripped through the browser. The `$filter` for categories (Phase 3, `categories/any(c:c eq '<value>')` with OData string escaping via `escapeODataString`) is verified against Graph in Phase 3 step 2. If Graph rejects it, the server filters each page after the fetch and refills to `pageSize` from following pages, up to 5 Graph calls per request. `nextCursor` carries the raw offset actually consumed, so the refill itself never overlaps or skips rows (Graph's own ordering caveat is in Phase 2 step 2).

---

## Security, Privacy & Access Control

- **Tenant isolation**:
  - Every read and write filters by `tenant_id` and `organization_id` from the resolved scope.
  - Graph calls use only the caller's own per-user credentials row (`integration_credentials` with `user_id = auth.sub`), so a user can never read another user's mailbox.
  - The import row and links are keyed by `user_id`, and `GET imports/:id` enforces ownership.
- **ACL** (Phase 2, `channel_ms365/acl.ts`, additive):
  - New `channel_ms365.contacts.import`.
  - `setup.ts` `defaultRoleFeatures` adds it to `superadmin`, `admin` and `employee` (Q5).
  - ACL labels are added to the five `auth` locale files (the repo-wide ACL catalog guard).
  - All route checks and the worker's re-check use wildcard-aware matching. The worker additionally verifies that the user still exists (not soft-deleted) and still has access to the import's organization, because commands run with `auth: null` and would otherwise enforce nothing about the user.
- **Credentials**: tokens are used server-side only and never returned or logged. Refreshes go through `refreshCredentialsIfNeeded`, which persists rotated refresh tokens. Lesson `provider-credentials-must-never-control-authenticated.md`: the Graph base URL comes from env, never from credentials or request input.
- **Encryption**: see Data Models → Encryption. No hand-rolled crypto.
- **Logging**: stable codes and ids only (`channel_ms365.contacts_fetch_failed`, `channel_ms365.contacts_import_item_failed` with `code`; two segments, matching `reportError`'s `ERROR_CODE_SHAPE` in `packages/shared/src/lib/telemetry/error-code.ts`). No names, emails or phone numbers. A catch that records an error also calls `reportError`.
- **XSS / encoding**: contact values are rendered as React text, never as HTML. OData string values are escaped with `escapeODataString`, and path ids are URL-encoded.
- **GDPR**:
  - Data minimisation: `$select` limits the fetched fields; nothing is persisted for contacts that are not imported; queue payloads carry ids only; `request_items` is encrypted and cleared when the job ends.
  - Provenance: each imported person carries `source = ms365_contacts`, `ownerUserId` = importer, and a link row (who imported it, from which contact id, in which import).
  - Consent: no consent, marketing permission or `newsletter_opt_in` is written or inferred. Imported records start with whatever defaults a manually created person has.
  - Erasure: deleting the person in the CRM removes its import links through the deletion subscriber. Import `result_items` keep only the deleted person's opaque CRM id and never a Graph contact id.
  - Lawful basis: importing contacts from a work mailbox into the organization's CRM is the operator's processing decision. The user guide states that `contactsImportEnabled` should only be switched on once the organization has a lawful basis (typically legitimate interest for B2B contacts) and covers it in its privacy notice.
- **Mutation guards**: `POST imports`, `DELETE imports/:id`, `PUT free-mail-domains` and (Phase 3) `PUT policy` call `runRouteMutationGuards`, merge `modifiedPayload`, and run `afterSuccessCallbacks` (failures are logged). Commands executed by the worker run through the command bus with their own interceptors.

## Cache

- No new cache entries. Contact pages are personal, live data and are served with `Cache-Control: no-store`.
- The free-mail policy is read once per match session: one `customer_settings` row lookup per review request, and one per import job, which treats it as a snapshot like its fallback windows. It is not cached, so a saved change applies on the next request or job with no invalidation chain.
- Writes made by the customers commands invalidate their own cache tags and indexes as today.

## Internationalization (i18n)

- `customers` (en, pl, de, es, ko): Phase 1 ships `customers.settings.freeMailDomains.{invalidDomain, notADefault, tooMany, loadFailed, saveFailed}` and the audit label `customers.audit.settings.freeMailDomains.save`; Phase 2 (with the settings UI, step 12) adds `customers.settings.freeMailDomains.{title, description, additional, excluded, defaults, effective, saved}`.
- `channel_ms365` (new `i18n/` folder, en, pl, de, es, ko):
  - `channel_ms365.contactsImport.*`: page title, toolbar button, states (`new`, `existing`, `imported`), company decision labels, `needsName`, every API error `code`, every import outcome code, every job-level `error_code` under `channel_ms365.contactsImport.errors.*` (`permission_revoked`, `channel_changed`, `abandoned`, `provider_unavailable`, `progress_unavailable`, `enqueue_failed`, `internal_error` and the gate codes), empty states, confirmation dialog, result summary, the reconnect prompt, and Phase 3 policy labels;
  - `channel_ms365.credentials.contactsImportEnabled.{label, helpText}` (the key shape `credential-translations.ts` reads for credential fields);
  - the capability labels `channel_ms365.optionalRequires.{customers, scheduler}` (required by the coupling gate);
  - ACL labels in `packages/core/src/modules/auth/i18n/*.json` (`auth.acl.features.channel_ms365.contacts.import`).
- Server-side error messages use `resolveTranslations()`; client code uses `useT()`. No hard-coded strings; internal errors carry the `[internal]` prefix.

## UI/UX

### Review page `backend/channel_ms365/contacts-import` (Phase 2)

- `page.meta.ts`: `requireAuth`, `requireFeatures: ['channel_ms365.contacts.import']`, `pageGroup` Customers, `navHidden: true` (entry points are the toolbar widget and direct links, not the sidebar). The customers permissions are gated in the page from `GET contacts/status` (`canViewCrm`, `canImport`), with an `<Alert>` naming the missing permission. The toolbar widget requires `channel_ms365.contacts.import`, `customers.people.manage`, `customers.people.view` and `customers.companies.view` (the features `GET contacts` needs). Its `widget.client.tsx` reads `GET contacts/status?summary=1` once per mount and renders the button only when `contactsImportEnabled || canConfigure`, so with the flag off (the default) employees see no button that leads to a disabled page. Entry points are the toolbar widget `channel_ms365.injection.contacts-import-button` on `data-table:customers.people.list:toolbar` (lucide `Download` icon, label `channel_ms365.contactsImport.toolbarButton`) and direct navigation.
- **Gate states**, driven by `GET status` (`gate`) and by the `code` of any `409` from `GET contacts` or `POST imports` (a revoked refresh token or a Graph `403` is only seen by those calls, while `status.gate` may still be `null`), with the same mapping, rendered with `<Alert>` and a single action:
  - not connected → link to Profile → Communication channels;
  - `contacts_import_disabled` → explain that an administrator must enable it (with a link to the integration settings when `status.canConfigure`);
  - `contacts_scope_missing` or `reauth_required` → **Reconnect Microsoft 365** button using the existing `useConnectChannel({ providerKey: 'ms365', returnUrl: <this page> })`;
  - `organization_scope_required` (the `400` every route returns when no organization can be resolved, see API Contracts) → asks the user to select an organization; the page sends no further request until the selection changes;
  - `channel_without_organization` → explains that the mailbox was connected without an organization, so contacts cannot be imported from it, and tells the user to remove it (Profile → Communication channels → Disconnect, which soft-deletes it) and connect again with an organization selected;
  - `channel_in_other_organization` → says the mailbox is connected in another organization (the organization the mailbox was connected in) and tells the user to switch to it (for a regular user, reconnecting does not move a mailbox, because the hub binds it to the home organization);
  - CRM unavailable → `<EmptyState>`;
  - `503 provider_unavailable` from `GET contacts` → an `<Alert>` with a *Retry* button, disabled until `retryAfterMs` (when present) has passed;
  - `409 import_in_progress` from `POST imports` (e.g. an import started in another tab) → the page re-reads `GET status` and re-attaches to `latestImport`;
  - `400 invalid_cursor` → the pager resets to the first page;
  - `429` from any route → the same `<Alert>` with a *Retry* button as `503`, disabled until the rate-limit body's retry hint (or 10 s) has passed.
  - Loading uses `<LoadingMessage>`.
- **Table**: `<DataTable extensionTableId="channel_ms365.contacts.import" />`, declared as a host in the module-root `channel_ms365/extension-points.ts` (`dataTableExtensionHost({ tableId: 'channel_ms365.contacts.import', source: 'backend/channel_ms365/contacts-import/page.tsx' })`, as customers declares its tables). There is no `entityId`, because candidates are not a custom-field entity, and no perspectives. The DataTable is rendered **without** its `pagination` prop. DataTable's capped-total mode derives *Next* from whether the page is full (`hasNextPage = data.length >= pageSize`, `DataTable.tsx` → `Pagination`), and Phase 3 filtering can return a short page that still has more, so it cannot drive cursor paging. Instead, the page renders its own small cursor pager under the table (`Button` primitives *Previous* / *Next* plus a *Page N* label, i18n), keeps a stack of returned cursors (page N ↔ cursor N), and enables *Next* exactly when `hasMore`. No `packages/ui` change is needed. Columns:
  - selection checkbox: disabled for `existing` (unless `pendingLink`, so the link a crashed import left can be completed as `recovered`), `imported`, and `needsName` rows until names are entered;
  - name: inline first/last name inputs, wrapped in `<FormField>`, when `needsName`;
  - email;
  - company name in Outlook;
  - **State**: `<StatusBadge>` — `new` → info, `existing` → neutral with tooltip listing matched people, `imported` → success;
  - **Company decision**: a select defaulting from `company`. For `existing` the options are *Link to {name}* (default) plus any other matched companies. For `new` the option is *Create company "{suggestedName}" ({domain})* with an editable name; it is the default only when `canCreateCompanies`, otherwise *No company*. Always offered: *Choose another company…* (`LookupSelect` on `GET /api/customers/companies`) and *No company*. The decision for `none` explains why (free-mail, no email).
- **Selection** is a host-owned column rendered with the `Checkbox` primitive, not DataTable's built-in row selection: the built-in one is page-scoped, appears only with bulk actions, and cannot disable single rows. The page registers no bulk actions. A widget that injects bulk actions into `data-table:channel_ms365.contacts.import:bulk-actions` would still switch on DataTable's own selection column (`hasInjectedBulkActions`); the spot stays part of the frozen contract, and the module documents this behaviour: the page's own selection stays authoritative and is the one *Import N contacts* reads. Injected `:filters` work as on other tables: DataTable applies a filter's `filterFn` to the loaded page on the client. A component test (lesson `declared-extension-hosts-need-real-mount-tests.md`) registers an injected column and an injected row action against the host and renders the real page, asserting both appear. The selection persists across pages in page state, keyed by `contactId` and holding the row's decision. A sticky footer shows *N selected* and **Import N contacts**. The selection is capped at 500 (or the Phase 3 policy's lower `maxItemsPerImport`); the button is disabled beyond it, with a message.
- **Confirmation dialog** summarises counts: people, companies to create (distinct normalized domains among rows with a *Create* decision, because the worker creates one company per domain; when edited names differ for one domain, the first selected row's name wins and the dialog shows it), companies to link. `Cmd/Ctrl+Enter` confirms and `Escape` cancels. The submit, the **Cancel** button (`DELETE imports/:id`, queued and running) and the import with *Import anyway* rows (a normal `POST imports`) are all non-`CrudForm` writes wrapped in `useGuardedMutation(...).runMutation(...)`, with `retryLastMutation` in the injection context.
- **Queued**: while the row's `effectiveStatus` is `queued` (from `GET status` → `latestImport` or `GET imports/:id`) and the tracked job, if present in `useProgress()`, is still `pending` or is `failed` with a `STALE_SWEEP_ERROR_PREFIX` message (a stale-swept pending job, not final; `meta.phase` is never cleared, so it is not used), the page shows an info Alert *Import queued* with a **Cancel** button (`DELETE imports/:id`). `useProgress()` reads `/api/progress/active`, which needs `progress.view`; `GET status` reports `canViewProgress`, and without it the page shows a *Refresh status* button that re-reads `GET imports/:id` on click instead of live progress.
- **Progress** (the page's own `useProgress()` shares the single event-bridge connection; its extra cost is a second 5 s `/api/progress/active` poll while a job is active, accepted as on other progress-aware pages): a `failed` job whose error message starts with `STALE_SWEEP_ERROR_PREFIX` is not treated as final: the page confirms with `GET imports/:id` and shows `effectiveStatus` (a swept job revives when its worker writes again). The page reads the job from the shared progress hook `useProgress()` (`@open-mercato/ui/backend/progress/useProgress`, the SSE feed with the polling backstop the top bar uses), matching on `progressJobId`. Its **Cancel** button calls `DELETE imports/:id`, so employees without `progress.cancel` can cancel their own import. Because SSE delivery is not guaranteed across processes (lesson `worker-emitted-progress-needs-polling-fallback-even.md`), the page fetches `GET imports/:id` once on mount (through `status.latestImport`: a non-terminal row is re-attached; a terminal one updated within the last 24 hours opens its result panel, an older one only shows a collapsed *Last import* link), once when the job reaches a terminal state, once when the tracked `progressJobId` was seen and is then absent from both `activeJobs` and `recentlyCompleted` (the active-jobs feed keeps only the last 30 s and 10 completed jobs, so a job that finishes while the tab is hidden or while its SSE event is lost drops out without a terminal state), and once on `visibilitychange` back to visible while an import is attached and not terminal. When such a read still returns a non-terminal `effectiveStatus` while the tracked job is stale-failed or absent, the page shows *Refresh status* and schedules one more read after the response's `recheckAfterMs`, a single timeout rather than a loop, so a worker that died without a redelivery never leaves the page on *running*. All of these are event-driven or one-shot; it runs no polling loop of its own, and `useProgress()` already carries the polling backstop. On completion, a result panel lists per-row outcomes with links to created people and companies, names the `possible_duplicate` rows from the page's in-memory selection snapshot while the page stays open (`result_items` holds ids and codes only, so after a reload the panel shows outcomes and counts without names); on that visit and any later one these contacts show their `pendingLink` badge and *Import anyway* toggle in the review table itself, so nothing is replayed from page memory or the cleared `request_items`, plus *Open imported people* (People list with the `ids` URL parameter; above 100 created people, one link per chunk of 100: *1–100*, *101–200*, …), and `flash()` shows a summary. The table then refetches the current page so imported rows turn `imported`.
- DS: semantic status tokens only, Tailwind text scale only, lucide icons, `aria-label` on icon-only buttons. No new DS primitives.

### Free-mail domains settings (backend persistence Phase 1, settings UI Phase 2)

- A section `components/FreeMailDomainsSettings.tsx`, mounted in `components/CustomersConfigurationSections.tsx` on `backend/config/customers` (existing page), built with `<SectionHeader>` and `<CollapsibleSection>`. Its description says the list decides which email domains never suggest a company, and is used by contact importers to decide company suggestions. It contains:
  - a read-only chip list of defaults, each with an "exclude" toggle;
  - a textarea or tag input for additional domains;
  - a read-only "effective" count.
- Save is a non-`CrudForm` write wrapped in `useGuardedMutation(...).runMutation(...)`, with `retryLastMutation` in the injection context. It sends the optimistic lock header built from the override's `updatedAt`, and conflicts surface via `surfaceRecordConflict(err, t)`.
- **Free-mail settings persistence** (backend; referenced from Commands & events). `customer_settings` rows are created lazily (on the first customers settings save), so the command writes through a `customers/lib/freeMailDomainSettingsStore.ts` helper in one transaction:
  - `INSERT (id, organization_id, tenant_id, created_at, updated_at) VALUES (…, now(), now()) ON CONFLICT (organization_id, tenant_id) DO NOTHING` (the other columns take their database defaults), so the row exists;
  - `SELECT … FOR UPDATE` on that row, which serializes concurrent saves of the organization's settings;
  - `enforceCommandOptimisticLockWithGuards(container, { resourceKind: 'customers.settings.free_mail_domains' (its own version stream, distinct from the whole settings row), resourceId: <the organization id>, current: lockedOverride?.updatedAt ?? null, request: ctx.request })` against the locked row's override. This applies the `OM_OPTIMISTIC_LOCK` evaluation (including `off` and allowlists) and the DI-overridable command lock guard (the enterprise extension point) exactly as other command writes do, and because the row is locked, no save can slip in between the check and the write. No new shared export is needed;
  - `UPDATE … SET free_mail_domain_overrides = :next, updated_at = now()`.
  - The override's `updatedAt` is always stored as `toISOString()`, and the expected token is normalized the same way before comparison.
  - A first save on a fresh organization inserts the row. GET returns `updatedAt: null`, so that first PUT carries no token and is unconditional: two administrators saving the very first override at the same moment can lose one edit. This is accepted (rare, visible on reload) and matches the framework contract for records without a version.
- If a later release drops a default domain, a stored `excluded` entry for it no longer validates. Reads prune such entries silently instead of blocking the next save.

### Integration settings (Phase 2) and policy (Phase 3)

- Phase 2: the `contactsImportEnabled` boolean appears in the generated Microsoft 365 credentials form. Its help text names the `Contacts.Read` delegated permission and the need for users to reconnect.
- Phase 3: a *Contacts import policy* widget on the existing integration detail spot `channelMs365DetailWidgetSpotId` (feature `channel_ms365.configure`), with `CrudForm`-style fields for the policy schema. The folder picker lists the configuring admin's own folders, because folder ids are per mailbox. Allowed folders are therefore matched by **display name** at fetch time, case-insensitively, and the schema stores names (`allowedFolderNames`) rather than ids. `GET /me/contactFolders` lists only the folders under the default Contacts folder, whose own name is localized, so the default folder is never matched by name: `includeDefaultFolder` decides whether it is allowed (default `true`, so a policy without folders keeps today's behaviour), and its id is derived explicitly: the `parentFolderId` of the top-level folders in the listing (or, when the user has no folders, of a `/me/contacts?$top=1&$select=parentFolderId` read). Any other unlisted folder id violates the policy (`skipped_policy`). Graph verification in Phase 3 step 2 confirms this. See Phase 3 step 4.

### Frontend Architecture Contract

- **Server/Client boundary**:
  - `page.tsx` is a client component, because the table, selection state and SSE progress are interactive;
  - `page.meta.ts` is server metadata;
  - the toolbar widget is a `widget.ts` (server) plus a `widget.client.tsx` button;
  - the settings section is a client component inside the existing customers config page.
- **`"use client"` ledger**: `contacts-import/page.tsx` (interactive table), `widgets/injection/contacts-import-button/widget.client.tsx` (navigation button), `customers/components/FreeMailDomainsSettings.tsx` (form state); Phase 3 adds the policy widget and the folder picker on the review page. No other client files.
- **Guardrails**:
  - no new third-party runtime dependencies (the workspace package `@open-mercato/queue` is added to `channel-ms365`);
  - no new providers or bootstrap code;
  - the page is route-split by Next.js;
  - no contact data is kept in `localStorage`/`sessionStorage`; selection lives in memory only;
  - RAM budget: N/A, no new providers or global stores; selection and cursor stack are page-local state bounded by 500 entries and 2,000 pages (offset cap 100,000 at the default page size of 50);
  - client blob budget: the page bundle adds < 30 kB gzip over the DataTable baseline, measured on the page's own client chunk (`@next/bundle-analyzer`, or the client build manifest entry of the generated module-page import) before and after, attached to the Phase 2 PR; every backend page is served through the `/backend/[...slug]` catch-all, so the Next.js build summary cannot isolate it.
- **Package build**: `channel-ms365` gets its first backend page. Its build already compiles `src/**/*.{ts,tsx}` and its `package.json` already exports `./*.tsx` and the deep entries. The PR verifies that the new page and widget resolve from the built package (lesson `workspace-packages-with-backend-pages-must-build-and.md`). It also gets its first `migrations/` folder, so the PR checks that the migrations and `.snapshot-open-mercato.json` are in the package's build and publish output, as for the other non-core packages with migrations (`webhooks`, `scheduler`, `documents`). Those are platform packages, and no integration-provider package ships migrations yet, so the PR also checks in a create-app standalone app (not only the monorepo) that `yarn db:migrate` discovers and applies the Phase 2 tables.
- **Interactivity tests**: covered by TC-CHANNEL-MS365-011/012 (hydration, selection across pages, dialog keyboard shortcuts).

## Configuration

| Setting | Where | Default |
|---|---|---|
| `contactsImportEnabled` | Microsoft 365 integration client config (resolved per organization first, then the organization-agnostic row, like the other client fields) | `false` |
| Free-mail overrides | Customers settings (per organization) | none (defaults only) |
| Contacts import policy | `channel_ms365_contact_import_policies` row (per organization, Phase 3) | default folder, no category filter, `businessDomainOnly: false`, `ownerMode: importer`, `maxItemsPerImport: 500` |
| `OM_CHANNEL_MS365_CONTACTS_IMPORT_CONCURRENCY` | env (optional). The worker's `concurrency` is captured by `yarn generate` into the generated registry, so the variable must be set when generating (or the worker started with `--concurrency`); `worker --all` may also clamp it to `OM_WORKERS_DB_CONNECTION_BUDGET` | `4` |

No new required env vars. The optional concurrency variable is documented in the package `AGENTS.md` and the user guide; if it is added to `apps/mercato/.env.example`, the create-app template is synced in the same PR (`yarn template:sync:fix`).

## Migration & Backward Compatibility

All changes are additive (`BACKWARD_COMPATIBILITY.md`):

| Surface (category) | Change | Classification |
|---|---|---|
| DB schema (8) | Phase 1: `customer_settings.free_mail_domain_overrides` (nullable). Phase 2: new tables `channel_ms365_contact_imports`, `channel_ms365_contact_import_links`. Phase 3: `channel_ms365_contact_import_policies` | ADDITIVE-ONLY ✔ |
| Auto-discovery files (1) | New convention files in `channel_ms365`: `encryption.ts`, `data/entities.ts`, `migrations/`, `api/` routes, `workers/`, `subscribers/`, `backend/`, `widgets/`, `extension-points.ts`, `i18n/` (existing conventions, newly used) | ✔ no convention change |
| Types (2) | `ms365ClientCredentialsSchema` gains one optional field `contactsImportEnabled` (`boolean | string`, read through a helper that returns the boolean as is and parses a string with `parseBooleanWithDefault`, as `channel_apns/lib/credentials.ts` does), and the inferred `Ms365ClientCredentials` type gains the optional property `contactsImportEnabled?: boolean | string`. The schema stays `.strict()` (no catch-all, so no index signature is added to the exported type and the health check keeps validating strictly). Older code would reject a row that has the field; rollback guidance is given below. | Optional field ✔ |
| Function signatures (3) | `defaultScopes()` / `parseScopes()` gain an optional `{ contactsImport?: boolean }` argument; output unchanged without it. `findCompaniesByDomains` gains an optional `{ allMatches, limitPerDomain, fallback }` options argument (the `www.d` variant query already ships in the helper's original contract in #10302, so no released caller sees a change), and the existing exported `findPeopleByAddresses` gains an optional `{ fallback }` options argument (Phase 1) | Optional param ✔ |
| API routes (7) | New routes only (Phase 1 settings, Phase 2 contacts/imports, Phase 3 policy; `POST /api/channel_ms365/test-seed` is test-only and returns 404 unless `OM_ENABLE_TEST_CHANNEL_SEEDING` is set). The People backend page gains an optional `ids` URL parameter | ✔ |
| Events (5) | None new; one new subscriber | ✔ |
| Widget spots (6) | Uses the existing `data-table:customers.people.list:toolbar` and integration detail spots. New: the DataTable host `channel_ms365.contacts.import`, which derives `data-table:channel_ms365.contacts.import` and its `:columns`, `:row-actions`, `:bulk-actions`, `:filters`, `:toolbar`, `:header`, `:footer` and `:search-trailing` spots; declared in `extension-points.ts` and frozen from their first release (all derived spots are frozen; the page documents that an injected `:bulk-actions` widget switches on DataTable's own selection column next to the host-owned one, see UI/UX) | ADDITIVE ✔ |
| Import paths (4) | New module-internal files (`customers/lib/freeMailDomains.ts`, `customers/lib/contactMatch.ts`, `channel_ms365/lib/*`); no existing path moves | ADDITIVE ✔ |
| DI names (9) | New `customerContactMatchService` | ✔ |
| Notification type IDs (11), AI agent/tool/UI-part/override IDs (12), CLI commands (13) | None | N/A |
| Module manifest (`requires`, `optionalRequires`) | `channel_ms365` adds `progress` to `requires` and `customers`, `scheduler` to `optionalRequires` (both resolved with `tryResolve`, with English capability labels; enforced by `yarn check:module-coupling --fail`, see Coupling gate, plus a unit test of the `crm_unavailable` path with customers absent) (and `@open-mercato/queue` as a package dependency). Apps that already enable `customers` gain no module, because `customers` requires `progress`; an app that enables `channel_ms365` without `customers` must now also enable `progress`, a core module in the default module list with no provider dependencies (`UPGRADE_NOTES.md` says so) | Additive with an upgrade note (a new hard `requires` entry) |
| ACL (10) | New `channel_ms365.contacts.import` | ✔ |
| Generated files (14) | Regenerated by `yarn generate` for new routes, pages, workers, entities and subscribers | ✔ |

- **Migrations**: each phase ships its migration and `.snapshot-open-mercato.json` update (Phase 1 in `customers`, Phase 2 in `channel_ms365`'s first `migrations/` folder). All are plain `ADD COLUMN` / `CREATE TABLE`; no data backfill is needed (the Phase 2 encryption-map backfill is described under Encryption).
- **Encryption map backfill** (Phase 2) runs in the table-creating migration (`buildEncryptionMapBackfillSql`), so existing tenants encrypt `request_items` from the first write.
- **Rollback**: dropping back to a release without Phase 2 while a tenant has `contactsImportEnabled: true` would make the strict schema reject that tenant's client config. The upgrade notes say to remove the key (a stored `false` is rejected as well) before downgrading, see Risks → Strict credential schema on downgrade. The schema is not relaxed, so the exported type and the health check keep their strictness.
- **Existing users**: nothing changes until an admin enables contacts import. After that, a user's first visit shows the Reconnect prompt.
- **`UPGRADE_NOTES.md`**: Phase 2 adds a short entry covering the opt-in flag, the Entra app-registration permission, reconnect, and running `yarn mercato auth sync-role-acls` so existing tenants' default roles receive `channel_ms365.contacts.import`.

---

## Implementation Plan

One PR per phase (Q6: one spec). Phase 1 builds on `main`, which contains [open-mercato/open-mercato#10302](https://github.com/open-mercato/open-mercato/pull/10302) (Q1). Phase 2 and Phase 3 follow in order.

### Phase 1 — Free-mail domain policy and contact matching (core `customers`)

1. `lib/freeMailDomains.ts`:
   - `DEFAULT_FREE_MAIL_DOMAINS` (frozen);
   - `resolveFreeMailPolicy(overrides)` → `{ effective: ReadonlySet<string> }`;
   - `isFreeMailDomain(domain, policy)`, which handles exact and subdomain matches.
   - Jest tests cover normalization, subdomain match, additions/exclusions, and the "excluded must be a default" rule.
2. Entity + migration: `CustomerSettings.freeMailDomainOverrides` (`jsonb`, nullable). Run `yarn db:generate`, keep only this change, and update the snapshot.
3. Command `customers.settings.save_free_mail_domains` with the before-image captured inside `execute` under the row lock, `captureAfter` / `buildLog` / `undo`, and `enforceCommandOptimisticLockWithGuards` against the `FOR UPDATE`-locked row's override `updatedAt` (see Commands & events; unit test: undo writes a fresh `updatedAt`). The existing settings commands have none of these, so they are not the template. Unit tests cover undo to `null` and to a previous override, and a stale-version conflict.
4. Route `api/settings/free-mail-domains/route.ts` (GET/PUT, `openApi`, mutation guards, optimistic lock).
5. The `{ allMatches, limitPerDomain }` option on `findCompaniesByDomains` (the `d` / `www.d` variant expansion already ships in #10302), and the `{ fallback: 'skip' }` option on both helpers (see Matching rules and Decryption budget). Unit tests cover a hashed `www.acme.com` company on an encrypted tenant and a plaintext `www.acme.com` company, both found for `acme.com` with the fallback arm skipped; with `allMatches`, a hashed and a plaintext company on one domain are both returned, oldest first; without the option the plaintext query is still not issued when the hash query resolved every input. Both are recorded in the blind-index spec's changelog in the same PR, together with the shared arm-4 warning helper for `fallback: 'skip'` callers and the stored-domain normalization gap (URL-shaped values, backfill as follow-up). Then `lib/contactMatch.ts` + DI registration `customerContactMatchService` with the full contract (`createMatchSession` with `matchContacts` / `rememberPerson` / `rememberCompany`, one-shot `matchContacts`, `filterLivePersonIds`, `filterLiveCompanyIds`, `describePeople`), with a unit test per method, including the memo and `excludeDomains`. Built on `findPeopleByAddresses`, `findCompaniesByDomains` and `normalizeDomains` from the blind-index spec. Jest tests cover: free-mail exclusion; several emails with a business domain second; several companies on one domain (oldest first, cap 5); deleted companies excluded; cross-organization data never returned; encryption on and off. The last uses the blind-index test harness.
6. i18n keys for validation errors in five locales. The settings **UI** section ships with Phase 2 (step 12), so a Phase 1 release has no visible setting pointing at a feature that does not exist yet.
7. Integration tests TC-CRM-FREEMAIL-001..002 (below; 003 ships with the Phase 2 settings UI). Then run `yarn generate`, typecheck, lint and tests.

### Phase 2 — Review and import (`channel-ms365`)

1. `credentials.ts`: `contactsImportEnabled`; `defaultScopes`/`parseScopes` append `Contacts.Read` when it is set; `integration.ts` field and help text; unit tests showing default scopes are unchanged when the flag is off.
2. `lib/graph-contacts-client.ts`: the `GraphContactsClient` interface (`listContacts`, `getContact`), with `getGraphContactsClient(credentials)` / `setGraphContactsClient`. It shares the mail client's private request, retry and link-guard helper, extracted into `lib/graph-request.ts` with per-call retry profiles and no behaviour change for mail. GET only. Before writing it, verify against Graph that `$orderby=displayName` with `$skip` is accepted on `/me/contacts` (fallback: no `$orderby`, Graph's default order). Neither order is guaranteed stable across `$skip` pages (ties on equal display names), so a contact may rarely repeat or be skipped between pages; this is tolerated because selection is keyed by `contactId` and the table refetches, and that `Prefer: IdType="ImmutableId"` yields stable ids for contacts (Microsoft documents it for messages, events and attachments). If it does not, record that contact ids can change when a contact moves between folders, and match a link whose id is gone by the contact's email on the next fetch (Phase 3 folder moves are the only trigger). Unit tests cover the `$select` shape, `$skip` paging, 403 → scope missing, the worker profile's 429 retry, the request profile never sleeping on `Retry-After`, 404, and "no non-GET method".
3. `lib/contacts-access.ts`: resolve the caller's channel and token as in the fetch flow, with unit tests for each gate code.
4. `lib/contact-mapping.ts`: Graph contact → candidate and command inputs (name fallback, email choice, phone fallback, truncation), with unit tests.
5. Entities `Ms365ContactImport`, `Ms365ContactImportLink`, the migration (including `buildEncryptionMapBackfillSql`), `encryption.ts`, and the retention worker. Unit tests: 180-day cutoff for terminal rows only, 30-day cutoff for `pending` links only, batching of 500, organization scoping, the schedule upsert from `POST imports` (idempotent, deterministic id valid for the scheduler validators). The deletion subscriber (step 10) gets a unit test asserting it issues exactly one `DELETE` on the links table and never reads or writes `channel_ms365_contact_imports`.
6. Worker `workers/contacts-import.ts` on queue `channel-ms365-contacts-import`, following the import flow and the import row lifecycle. Every raw statement (lease acquisition, keepalive, reconciliation compare-and-sets, the queued-cancel UPDATE, retention purges; raw statements may only ever set `request_items` to `NULL`, never write it, because only the ORM path encrypts it) lives in `lib/contact-import-store.ts`, shared by the routes and the worker (lesson `keep-raw-sql-out-of-api-route-handlers.md`), with unit tests for each predicate. Unit tests cover:
   - every outcome code;
   - resume after redelivery of a `running` row;
   - no-op on a terminal row;
   - cancellation via `markCancelled`;
   - every `permission_revoked` cause: a feature removed, organization access narrowed, user soft-deleted;
   - wildcard ACL matching;
   - the row's `channel_id` differs from the resolved channel (another mailbox connected after the POST) → job `failed/channel_changed` before any item, with no Graph item read; the same code when the credentials' email changes between two items, before the refresh;
   - three consecutive items failing with `provider_unavailable` stop the job with job-level `provider_unavailable`, leaving later items without result entries; a success in between resets the counter;
   - a company check failing (`company_gone`, `company_domain_missing`) writes no pending link, so a later import of the contact is `created`, not `possible_duplicate`;
   - lease: a second delivery while the first is alive is a no-op; takeover after 45 s without keepalive; lost lease stops writes;
   - imports of two users of one organization run in parallel; each job's re-match and memo prevent it from duplicating its own records;
   - a stalled redelivery within 45 s of the last keepalive enqueues exactly one delayed re-check; the re-check takes over a dead attempt or exits, and never re-enqueues;
   - a delivery finding a `running` row older than 5 minutes, or a `queued` row older than 24 hours, abandons it (or cancels it when cancel was requested) and does not resume it;
   - `onJobAbandoned`, called with the real BullMQ envelope, abandons a queued row, enqueues one re-check for a running row refreshed less than 5 minutes ago, abandons an older one, and ignores an envelope it cannot parse;
   - a lost-lease attempt makes no `incrementProgress` call, and a takeover resets `processedCount` from `result_items`;
   - a gate failure after a cancel request ends the row and the job `cancelled`;
   - a cancel requested while queued is honoured right after the lease, before any gate;
   - a keepalive whose row UPDATE returns no row does not touch the job heartbeat;
   - a failed delayed re-check enqueue is reported and leaves the row to reconciliation;
   - access gates failing in the worker (channel gone, flag off, scope removed, reauth) → job `failed` with the gate code before any item;
   - identity (tenant, organization, user) is read from the row, not the payload;
   - the retention run reconciles another user's stale `queued` and `running` rows (`request_items` cleared, job closed) before purging;
   - `cancel_requested_at` stops the job; a rejected command (the test client swaps in a command handler stub that throws `CrudHttpError(400)` for the person create) deletes the pending link, records `command_validation_failed` and the created company; `name_missing` is produced by `contact-mapping` before any command runs;
   - a queued import cancelled through `DELETE imports/:id` → row and job `cancelled`, and its delivery exits;
   - crash between the person command and finalize, then a re-import after the dead attempt was abandoned: email contact → link completed (`created`, code `recovered`), no-email contact → `possible_duplicate`, and `confirmNoDuplicate` imports it;
   - in-job memo: two contacts sharing a new domain (encryption on, map without `hashField`) → one company;
   - an existing company stored as `www.acme.com` **outside** the newest-500 fallback window (encrypted tenant, found through the hash arm) and one stored as `https://acme.com/` inside the fallback window are both suggested for `jan@acme.com`;
   - `request_items` parsed back from the decrypted string on an encrypted tenant;
   - `finalize_failed` after a committed command;
   - the keepalive (heartbeat touched while a Graph call is slow);
   - reconciliation of an abandoned row;
   - enqueue failure compensation;
   - the command context carries `organizationScope.tenantId` (a tenant mismatch is rejected).
7. Routes `contacts/status`, `contacts`, `contacts/imports` (POST), `contacts/imports/[id]` (GET, DELETE), with `openApi` and metadata. The per-user rate limits are covered by route-handler unit tests (past the limit → `429`), because integration runs disable rate limiting unless the gated rate-limit mode is on (`packages/shared/src/lib/ratelimit/config.ts`, `.ai/qa/gated-integration-tests.md`).
8. Add `progress` to `channel_ms365`'s `requires` (the worker needs `progressService`). This makes the mail channel module depend on `progress`, also in apps that run the mail channel without `customers`; that is acceptable because `progress` is a core module enabled in the app's default module list (`apps/mercato/src/modules.ts`) with no dependencies of its own on providers, and `UPGRADE_NOTES.md` names it. The hub deliberately does not require `progress` (`communication_channels/__tests__/module-requires-progress.test.ts`; `channel-import-history.ts` resolves `progressService` with `allowUnregistered`), because its import history is optional bookkeeping beside the poll. The contacts import differs: its job carries the top-bar entry the page tracks and the cancel path for holders of `progress.cancel`, and its abandonment, cancel and re-attach rules all read the job. A soft dependency would still need a declaration for the coupling gate and would add a third unavailable state to the worker for no practical gain. ACL feature, `setup.ts` defaults, auth locale labels, and `scripts/package-peer-deps-allowlist.json` if new peer deps appear. `packages/channel-ms365/package.json` gains `@open-mercato/queue: workspace:*` (for `createModuleQueue`, as `channel-imap` and `channel-discord` declare it); no other new dependency.
9. `source` value: `customers.people.create` already creates the `source` dictionary entry through `ensureDictionaryEntry(kind: 'source')` on the first import, with the value as its label. `channel_ms365` does not write the customers dictionary itself, so no cross-module write bypasses commands. Administrators can relabel the entry in the customers dictionary settings, and the user guide says so. Side effect to document: every imported `jobTitle` also creates a `job_title` dictionary entry, as for manually created people.
10. Subscriber `purge-links-on-person-deleted.ts`: hard-deletes the person's links.
11. Review page, toolbar widget, i18n (new `i18n/` folder, five locales); verify the built package resolves the new TSX entrypoints (the `./*.tsx` export map already exists). A component test mounts the real page with an injected column and row action on the `channel_ms365.contacts.import` host.
12. Free-mail domains settings section (`components/FreeMailDomainsSettings.tsx` in `CustomersConfigurationSections.tsx`), with customers i18n.
13. People page (`customers/backend/customers/people/page.tsx`): accept an optional `ids` URL parameter and forward it to the list API's existing `ids` filter (additive), for *Open imported people*. The page rewrites its URL from state on every change and drops unknown parameters, so `ids` is kept in page state, carried through that URL-mirroring effect, and shown as a removable filter chip (*Imported people (N)*); removing the chip clears it.
14. Test seam for integration tests, gated by the hub's `isTestChannelSeedingEnabled()` (`OM_ENABLE_TEST_CHANNEL_SEEDING`; the route returns 404 when unset). Its `metadata` is `requireAuth` plus `channel_ms365.contacts.import`; every action acts only on the caller's own rows in the caller's organization; mutation guards are deliberately not run, as for the hub's test seam, because it is test-only. `POST /api/channel_ms365/test-seed` with action `connect-contacts-channel` saves a `channel_ms365` credentials row for the caller holding a fake access token and no `refreshToken` (so a forced refresh after a seeded `401` throws `REQUIRES_REAUTH` in the adapter before any call to Entra), the mailbox `email` (default a per-test address; the channel's `externalIdentifier` is the same), the granted scopes under test and `testContacts: GraphContact[]`. It then creates the channel through `createConnectedChannelRow` with `pollIntervalSeconds: null` (it also accepts `status: 'requires_reauth'`, which creates the channel in that status, and `withoutUserCredentials: true`, which creates the channel with no user-credentials row and `credentialsRef` set to the tenant's client-config row id (so the channel is active and only that row resolves); and, when the action passes `withoutOrganization: true`, `organizationId: null` with the credentials row under the tenant id, as the hub stores a connection made without a home organization), so the hub's poll tick (`poll_interval_seconds IS NOT NULL`) never picks it up and no mail call reaches Microsoft. The accessor is `getGraphContactsClient(credentials)`: when `isTestChannelSeedingEnabled()` and the credentials carry `testContacts`, it returns an in-memory client over that array, otherwise the real (or `setGraphContactsClient`-swapped) client, and `refreshCredentialsIfNeeded` is skipped for that row because its fake `expiresAt` lies far in the future. The data lives in the encrypted credentials row, so it works across the app and worker processes. Two more test-only actions hold imports deterministically, because integration runs default to managed workers (`drainIntegrationQueue` treats an unset `AUTO_SPAWN_WORKERS` as managed and `worker --all` picks a job up as soon as it is enqueued, so "not draining" does not keep a job queued): `create-queued-import` inserts an import row and its pending `ProgressJob` for the caller through the same store and validation as `POST imports` but does not enqueue it, and `release-import` enqueues that row's job, also for a row that `simulate-dead-attempt` set to `running`. The in-memory Graph client also honours `testGraphStatus` (every call answers with that HTTP status, e.g. `401` for a revoked token or `403`) and `testGraphDelayMs` from the seeded credentials, so a running import stays running long enough to be cancelled. Two actions build dead or swept states without a live worker: `simulate-dead-attempt` turns one of the caller's held `queued` rows into `running` with a random `attempt_id` and `updated_at` backdated by a given age (no worker holds it, so no keepalive undoes the backdate), and `stale-sweep-job` backdates that row's `ProgressJob` (`heartbeat_at`, `created_at`) so the next `GET /api/progress/active` sweeps it. This is an accepted test-only write into progress-owned columns (`progress_jobs.heartbeat_at`, `created_at`), reachable only with the seeding flag; it runs through the ORM entity the progress module exports, so a column rename there fails typecheck rather than silently at runtime. `count-links` returns the number of the caller's own link rows for a given `contactId` (any state), so TC-013 can observe the deletion subscriber. `purge-imports` deletes the caller's own import rows and links, so tests clean up what they created in `finally`. A further action, `backdate-import`, sets `created_at` / `updated_at` of one of the caller's own import rows, so reconciliation can be tested without waiting (it can also backdate a `running` row to simulate a dead worker). A provider-owned route is used rather than the hub's `connect-channel` action, because that action connects the hub's stub provider, whose credentials live under a different integration id.
15. Docs: `apps/docs/docs/user-guide/communication-channels-ms365.mdx` gets a *Contacts import* section (Entra permission, enabling, reconnect, privacy note). Also update `UPGRADE_NOTES.md` and the package `AGENTS.md`.
16. Integration tests TC-CHANNEL-MS365-007..013, each declaring `dependsOnModules: ['customers']`. Then run `yarn generate`, build packages, typecheck, lint, tests and `yarn check:module-coupling --fail`.

### Phase 3 — Selectivity policy (`channel-ms365`)

1. Entity `Ms365ContactImportPolicy` + migration. The first save inserts the row; a concurrent first save loses on the unique `(tenant_id, organization_id)` index and returns `409` with the standard conflict body; later saves use the row's `updated_at` lock. The routes `GET/PUT /api/channel_ms365/contacts/policy` (feature `channel_ms365.configure`, `runRouteMutationGuards`, optimistic lock on the row's `updated_at`) persist it through the command `channel_ms365.contact_import_policy.save`, which snapshots the previous policy (or its absence) and whose undo restores it.
2. Graph client gains `listContactFolders` and `listFolderContacts`. Category `$filter` is verified against Graph, with the server-side fallback described in API Contracts.
3. Fetch enforces the policy: folder must be allowed (`403 { code: 'folder_not_allowed' }`), category filter applied, `businessDomainOnly` hides `none` rows (`free_mail`, `no_email`, `invalid_domain`, and `own_domain`, so colleagues are hidden too). Post-fetch filtering uses the same refill rule as the category fallback (up to 5 Graph calls per request), so pages are not short. Import re-validates each item against the policy at execution time; the worker resolves `parentFolderId` to folder names with one `listContactFolders` call per job (child folders included, worker retry profile; the default Contacts folder's id is derived as in the policy UI section and is allowed only with `includeDefaultFolder`; any other unlisted id is `skipped_policy`), and violating items get outcome `skipped_policy`. `ownerMode: 'none'` leaves `ownerUserId` unset.
4. Folder picker on the review page; policy widget on the integration detail spot; i18n.
5. Integration tests TC-CHANNEL-MS365-014..015.

### File Manifest

| File | Phase | Action |
|---|---|---|
| `packages/core/src/modules/customers/lib/freeMailDomains.ts` | 1 | Create |
| `packages/core/src/modules/customers/lib/contactMatch.ts` | 1 | Create |
| `packages/core/src/modules/customers/lib/freeMailDomainSettingsStore.ts` | 1 | Create |
| `packages/core/src/modules/customers/lib/{findCompaniesByDomains,findPeopleByAddresses,findBlindIndexMatches}.ts` | 1 | Modify (options; export the arm-4 and undecryptable warning helper and `isEncryptedField`) |
| `.ai/specs/2026-09-04-customers-email-domain-blind-index.md` | 1 | Modify (changelog entry) |
| `packages/core/src/modules/customers/di.ts` | 1 | Modify (register `customerContactMatchService` as scoped, so its default `em` is the request's or the worker job container's, never the root one) |
| `packages/core/src/modules/customers/data/entities.ts` + migration + snapshot | 1 | Modify / Create |
| `packages/core/src/modules/customers/data/validators.ts` | 1 | Modify (`customerFreeMailDomainsRequestSchema` for the route body, `customerFreeMailDomainsUpsertSchema` for the command; stored JSON is read with `parseFreeMailDomainOverrides` in `lib/freeMailDomains.ts`) |
| `packages/core/src/modules/customers/commands/settings.ts` | 1 | Modify (new command) |
| `packages/core/src/modules/customers/api/settings/free-mail-domains/route.ts` | 1 | Create |
| `packages/core/src/modules/customers/components/FreeMailDomainsSettings.tsx` + `components/CustomersConfigurationSections.tsx` | 2 | Create / Modify (customers files in the Phase 2 PR: route the review to customers owners too) |
| `packages/core/src/modules/customers/backend/customers/people/page.tsx` | 2 | Modify (`ids` URL parameter, step 13; customers owners review) |
| `packages/core/src/modules/customers/i18n/*.json` | 1, 2 | Modify (Phase 1 validation keys, Phase 2 settings section keys) |
| `packages/channel-ms365/src/modules/channel_ms365/lib/{credentials,graph-request,graph-client,graph-contacts-client,contacts-access,contact-mapping}.ts` | 2 | Modify / Create |
| `packages/channel-ms365/src/modules/channel_ms365/{acl,setup,integration,encryption,index}.ts` | 2 | Modify / Create (`index.ts`: `requires`, `optionalRequires`) |
| `packages/channel-ms365/src/modules/channel_ms365/lib/contact-import-store.ts` | 2 | Create |
| `packages/channel-ms365/src/modules/channel_ms365/lib/adapter.ts` | 2 | Modify (pass `{ contactsImport }` on the consent and exchange scope paths, not on refresh) |
| `packages/channel-ms365/src/modules/channel_ms365/__integration__/fixtures.ts` | 2 | Modify (seed the boolean flag for TC-006; `createMs365Sandbox` gains `features` and extra-users options, because TC-007..013 need `channel_ms365.contacts.import`, the `customers.*` view and manage features, `progress.view`, second and third users and an admin with `channel_ms365.configure`) |
| `packages/channel-ms365/src/modules/channel_ms365/__integration__/TC-CHANNEL-MS365-006.spec.ts` | 2 | Modify (boolean field, scopes with and without `Contacts.Read`) |
| `packages/channel-ms365/src/modules/channel_ms365/extension-points.ts` | 2 | Create (DataTable host) |
| `packages/channel-ms365/package.json` | 2 | Modify (`@open-mercato/queue`) |
| `packages/channel-ms365/src/modules/channel_ms365/data/entities.ts` + `migrations/` | 2 | Create |
| `packages/channel-ms365/src/modules/channel_ms365/data/validators.ts` (route zod schemas) | 2 | Create |
| `packages/channel-ms365/src/modules/channel_ms365/api/...` (status, contacts, imports, imports/[id], test-seed) | 2 | Create |
| `packages/channel-ms365/src/modules/channel_ms365/workers/{contacts-import,contacts-import-retention}.ts` | 2 | Create |
| `packages/channel-ms365/src/modules/channel_ms365/subscribers/purge-links-on-person-deleted.ts` | 2 | Create |
| `packages/channel-ms365/src/modules/channel_ms365/backend/channel_ms365/contacts-import/{page.tsx,page.meta.ts}` | 2 | Create |
| `packages/channel-ms365/src/modules/channel_ms365/widgets/...contacts-import-button` + `injection-table.ts` | 2 | Create / Modify |
| `packages/channel-ms365/src/modules/channel_ms365/i18n/*.json` | 2 | Create (including the `optionalRequires` capability labels) |
| `packages/core/src/modules/auth/i18n/*.json` | 2 | Modify (ACL labels) |
| `apps/docs/docs/user-guide/communication-channels-ms365.mdx`, `UPGRADE_NOTES.md`, `packages/channel-ms365/AGENTS.md` | 2 | Modify |
| `packages/channel-ms365/src/modules/channel_ms365/api/.../policy`, policy command, `Ms365ContactImportPolicy` entity + migration, policy widget | 3 | Create |
| `packages/core/src/modules/customers/__integration__/TC-CRM-FREEMAIL-001..003.spec.ts`, `packages/core/src/modules/customers/lib/__tests__/*` | 1, 2 | Create (integration specs and unit tests) |
| `packages/channel-ms365/src/modules/channel_ms365/__integration__/TC-CHANNEL-MS365-007..015.spec.ts`, `packages/channel-ms365/src/modules/channel_ms365/**/__tests__/*` | 2, 3 | Create (integration specs and unit tests) |

## Integration Test Coverage

All tests are self-contained: each creates its own organization, user, role, channel, companies and people through API fixtures (`createMs365Sandbox`, `crmFixtures`) and deletes them in `finally` (import rows and links through the seam's `purge-imports`). None makes a live Microsoft call; Graph is replaced by the test seam (Phase 2 step 14). Queues are drained with `drainIntegrationQueue('channel-ms365-contacts-import')`. Every spec that calls a customers API declares `integrationMeta = { dependsOnModules: ['customers'] }`. Seeded channels have polling disabled, so no mail call is ever made.

Integration tests that wait for an import first drain the queue, then poll `GET imports/:id` until a terminal status, with a timeout. A drain alone is not enough: managed-mode `drainIntegrationQueue` waits only for ready and active jobs. The stalled-redelivery re-check needs stall detection, which the local strategy used by integration runs does not have, so it is covered by the Phase 2 step 6 unit tests, not by an integration test.

| ID | Phase | Path | Asserts |
|---|---|---|---|
| TC-CRM-FREEMAIL-001 | 1 | `GET/PUT /api/customers/settings/free-mail-domains` | fresh organization with no `customer_settings` row: first save succeeds (no false 409); a PUT without a lock header after an earlier save succeeds; defaults returned; add `example-mail.test` + exclude `wp.pl` → effective updated; invalid domain → 400 field error; excluding a non-default → 400; stale `updatedAt` → 409 conflict |
| TC-CRM-FREEMAIL-002 | 1 | same routes, ACL + isolation | user without `customers.settings.manage` → 403; org A override not visible from org B |
| TC-CRM-FREEMAIL-003 | 2 | Customers settings UI section | renders defaults, saves an addition, shows conflict bar on concurrent edit |
| TC-CHANNEL-MS365-006 (extended) | 2 | Integrations detail + credentials API | `contactsImportEnabled` is declared as a boolean field; saving `true` then `false` round-trips; with `false` the initiate URL's scopes equal today's defaults, with `true` they add `Contacts.Read`. `createMs365Sandbox.saveClientCredentials` is widened to accept booleans. |
| TC-CHANNEL-MS365-007 | 2 | `GET contacts/status` + gate codes | `gate.code` is asserted for each state: no channel → `channel_not_connected`; two mailboxes connected through the test seam's `connect-contacts-channel` action with different emails, then the later one disconnected through the hub test seam's `disconnect-channel` action → `reauth_required` (the older mailbox is never served with the orphaned token); a channel whose user-credentials row is missing, so only the tenant's client-config row resolves → `reauth_required`; a channel disconnected through the hub test seam's `disconnect-channel` action → `channel_not_connected` (its orphaned credentials row is not used); a channel set to `requires_reauth` → `reauth_required` with no Graph call; a seeded channel with a null organization → `channel_without_organization`, and after that channel is removed through `DELETE /api/communication_channels/channels/:id` and connected again with an organization the gate clears; a user whose home organization holds the channel and who also has access to a second organization selects the second one → `channel_in_other_organization` with the home `gate.organizationId`; flag off → `contacts_import_disabled`; a super-admin on a foreign tenant with *All organizations* selected (no organization resolvable) → `GET status` and `GET contacts` return `400` `organization_scope_required`; seeded channel whose stored scopes lack `Contacts.Read` → `contacts_scope_missing` and `scopeGranted: false`; `GET contacts` returns the same code as a `409`; full seed → ready; missing feature → 403 |
| TC-CHANNEL-MS365-008 | 2 | `GET contacts` matching | cross-phase seam: a `@example-mail.test` contact first suggests a company (`new`), and after an organization override adds `example-mail.test` (not a default) it becomes `none/free_mail`, and excluding `wp.pl` makes a `@wp.pl` contact suggest a company; seeded contacts: one matching an existing person by email → `existing`; one at the domain of a fixture company → `company.type: 'existing'` with that company default; one at an unknown business domain → `new`; one at `gmail.com` → `none/free_mail`; one with only a display name → `needsName`; org-B company with the same domain never returned; paging with `pageSize=2`, `hasMore` and `nextCursor`; a tampered cursor → 400 `invalid_cursor` |
| TC-CHANNEL-MS365-009 | 2 | `POST contacts/imports` + worker + `GET imports/:id` (run with tenant encryption on) | import of link/create/none decisions → people created with `source = ms365_contacts`, owner = caller, company links as chosen; two contacts sharing a new domain with `create` → exactly one company (`companyOutcome: 'reused'`); re-fetch shows `imported`; re-import of the same contact → `skipped_imported`; an `existing` contact sent anyway → `skipped_existing`; results contain no names/emails |
| TC-CHANNEL-MS365-010 | 2 | import validation, ACL, concurrency | > max items → 400; duplicate `contactId` → 400; `create` without `customers.companies.manage` → 403; `link` to other-org company → 400 `company_not_found`; second import by the same user while one is held queued (`create-queued-import`) → 409 `import_in_progress`; imports by two users of one organization both complete; in its own organization, so no other import's purge reconciles it first, a dead running import of user A (`simulate-dead-attempt`, older than 5 minutes) is reported by `GET imports/:id` with `effectiveStatus: 'failed'` and `effectiveErrorCode: 'abandoned'` while `status` is still `running`, then with `status: 'failed'` and `errorCode: 'abandoned'` after the reconciling write, and A's next `POST imports` is accepted; a dead running row between 45 s and 5 minutes is taken over by a released delivery and completes; an employee without `progress.cancel` cancels a held queued import and a running one (slowed by `testGraphDelayMs`) with `DELETE imports/:id`; another user's `DELETE` → 404; another user's import id → 404; an admin with `channel_ms365.configure` reads another user's import (no result entry carries `contactId` or any Graph id), person ids only when they also hold `customers.people.view` and company ids and `companyOutcome` only with `customers.companies.view`; a seeded abandoned row (backdated through the test seam) is reconciled to `failed/abandoned` and a new import is accepted; another user's next import in the organization reconciles a third user's stale row through the in-worker purge (read back by an admin holding `channel_ms365.configure` through `GET imports/:id`: `failed`, `errorCode: 'abandoned'`); a stale-swept `ProgressJob` alone does **not** abandon a held row (`stale-sweep-job`, then `GET /api/progress/active`, then `GET imports/:id` still reports `queued`); a held queued import backdated past 24 hours and then cancelled with `DELETE imports/:id` ends `cancelled`, not `failed`; `DELETE imports/:id` on a dead running row (`simulate-dead-attempt`, older than 45 s) ends the row and its job `cancelled`; importer's role loses `customers.people.manage` between POST and execution (the test holds the import with `create-queued-import`, revokes, then calls `release-import` and drains) → job `failed/permission_revoked`, no people created |
| TC-CHANNEL-MS365-011 | 2 | Review page UI | toolbar button on People list navigates to the page; with the flag off an employee sees no button and an admin holding `channel_ms365.configure` does; gate Alerts for disabled/scope-missing and for an unresolvable organization (`organization_scope_required`); a channel seeded with `testGraphStatus: 401` has `status.gate: null` but `GET contacts` answers `409 reauth_required`, and the page shows the *Reconnect Microsoft 365* Alert; badges per state; selection kept across pages; `needsName` row becomes selectable after names entered; confirm dialog via `Cmd/Ctrl+Enter`, `Escape` cancels |
| TC-CHANNEL-MS365-012 | 2 | Review page import + progress | import completes via SSE progress, result panel lists outcomes, rows switch to `imported`; a user who leaves the page during an import and returns after it finished sees that import's result panel and *Open imported people* (from `status.latestImport`); *Open imported people* lands on the People list filtered to exactly the created ids, shows the *Imported people (N)* chip, keeps other URL parameters (search, sort) across interactions, and removing the chip clears the filter; a held queued import (`create-queued-import`) shows the *Import queued* Alert while `effectiveStatus` is `queued` and the tracked job is `pending` (or the viewer lacks `progress.view`), and can be cancelled; an import that completes while the page is hidden for more than 30 s shows the result panel when the page becomes visible again (a smoke test: the event bridge keeps delivering to hidden tabs, so the dropped-event path itself is covered by a component unit test that withholds the terminal event) |
| TC-CHANNEL-MS365-013 | 2 | Person deletion subscriber | delete an imported person, then wait for the persistent subscriber (poll the test seam's `count-links` with a timeout until it returns 0, since it runs in the events worker; `GET contacts` alone already reads `new` once the person is soft-deleted) → its link is gone, the contact shows `new` again and can be re-imported |
| TC-CHANNEL-MS365-014 | 3 | `GET/PUT contacts/policy` | `channel_ms365.configure` required; stale lock → 409; undo restores previous policy |
| TC-CHANNEL-MS365-015 | 3 | policy enforcement on fetch/import | disallowed folder → 403 `folder_not_allowed`; with `includeDefaultFolder: false` and one allowed subfolder, fetching the default folder → 403 `folder_not_allowed` and an item from it → `skipped_policy`; `requiredCategories` hides other contacts; `businessDomainOnly` hides free-mail, no-email, invalid-domain and own-domain rows (a seeded contact on the mailbox's own domain, excluded through `excludeDomains`) and pages stay full; `ownerMode: none` leaves owner empty; an item violating policy at execution → `skipped_policy`; with filtering active, walking every `nextCursor` returns each matching contact exactly once |

Jest (unit) coverage is listed per step in the Implementation Plan. It includes the existing `TC-CHANNEL-MS365-003` scope assertion, which must stay green unchanged with the flag off.

---

## Risks & Impact Review

#### Domain or email match misses on encrypted tenants
- **Scenario**: Phase 1 lands before the blind-index spec. Equality lookups on encrypted `domain` / `primary_email` return no rows, so duplicates are created and companies are missed.
- **Severity**: High
- **Affected area**: matching, CRM data quality
- **Mitigation**: hard ordering (Q1). The match service calls only the blind-index helpers. Unit tests run with encryption on.
- **Residual risk**: tenants that skip the backfill (`mercato customers lookup-hashes:backfill`) still rely on the bounded fallback scan (newest 500 people). The same holds when no lookup pepper resolves: the blind-index fields require a keyed hash, and `resolveLookupPepper` tries `LOOKUP_HASH_PEPPER`, then `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, then `TENANT_DATA_ENCRYPTION_KEY`; with none of them set, `tenantDataEncryptionService` writes no hash and only warns, and every match falls back to the newest-500 window even with a reconciled map. The user guide names these variables next to the backfill step.

#### Duplicate people or companies from concurrent imports
- **Scenario**: two salespeople import the same new customer at the same moment.
- **Severity**: Low
- **Affected area**: customers data
- **Mitigation**: each item re-matches immediately before its creates (committed data plus the job's memo), and company `create` reuses a company that exists by then, so the window is the few hundred milliseconds between one job's re-match and its commit. That holds when other users' records carry hashes or plaintext. In an organization whose map is not reconciled, or where no lookup pepper resolves, colleagues' records committed after a job's start are invisible to its re-match (the window was decrypted at job start and the plaintext arm sees ciphertext), so two overlapping jobs can duplicate a shared new contact for their whole overlap; team onboarding, where several users import at once, is the case to watch, and the user guide recommends finishing the backfill and pepper setup first. Within a job, items are sequential and the memo resolves records the job itself created. The review page marks existing records as `existing`, so colleagues importing later see what was imported.
- **Residual risk**: a duplicate when two users import the same new contact within that window, the same exposure as manual creates and the Excel import today. Per-organization serialization is the documented follow-up (D10) if this is observed.

#### Partial import after a crash
- **Scenario**: the worker dies mid-job, or between a customers command committing and the finalize transaction.
- **Severity**: Medium
- **Affected area**: import completeness, duplicates
- **Mitigation**:
  - A redelivered attempt (a stall redelivery or the single re-check) takes over the row lease after 45 s without keepalive and resumes after the last recorded item. A second worker death in the same import (e.g. a rolling deploy) usually exhausts the re-check, and the row ends `abandoned` after 5 minutes; the user re-runs the import, and already imported contacts are skipped as `imported`.
  - The pending link written before the commands is kept for 30 days as crash evidence. A contact with an email is matched to the created person. A contact without an email is reported as `possible_duplicate`, and the user can confirm it with *Import anyway*.
- **Residual risk**: the user has to check `possible_duplicate` items by hand (rare). Recovery after a crash can also count a colleague's person as `recovered` when the colleague imported the same new email concurrently and was between its person create and finalize (its link is still `pending`); this is part of the accepted concurrent-import race (D10). A contact without an email whose import crashed mid-item and that is re-imported more than 30 days later can be duplicated, because its pending link has been deleted for data minimisation.

#### Import blocked by a stuck job
- **Scenario**: the enqueue fails, the worker process disappears, a stalled-job redelivery arrives before the 45 s takeover, or a delivery exhausts its attempts before taking the lease (e.g. a database failover longer than the retry backoff; no `onJobAbandoned` call follows). A `queued`/`running` row then blocks new imports for that user.
- **Severity**: Medium
- **Affected area**: user's ability to import
- **Mitigation**: enqueue failures are compensated synchronously. A stalled redelivery that finds a live attempt enqueues one delayed re-check, which takes over a dead attempt after 45 s. The owner's POST fails the caller's `running` rows without a keepalive for 5 minutes and `queued` rows older than 24 hours. The owner can cancel at any time: the Queued Alert and its Cancel button follow the row's `effectiveStatus`, so they stay visible after the job leaves the progress feed; a `queued` row stranded by exhausted attempts is cancelled by the owner at once, or abandoned after 24 hours.
- **Residual risk**: after a hard crash, about 5 minutes for a `running` row before a new import is accepted; a stranded `queued` row blocks until the owner cancels it (the Cancel button is always shown) or for up to 24 hours. Other users are never blocked.

#### Duplicate people from contacts without an email
- **Scenario**: two salespeople import the same contact that has no email. Dedup by email cannot apply, and links are per user, so two people are created.
- **Severity**: Low
- **Affected area**: CRM data quality
- **Mitigation**: the review page marks rows without an email (company reason `no_email`), and the user guide explains that such contacts are deduplicated only per importer. A duplicate is removed by deleting it from the People list (there is no person merge in `customers` today).
- **Residual risk**: occasional duplicate people for email-less contacts.

#### Decryption cost of matching
- **Scenario**: the blind-index fallback arm decrypts up to 500 people and 500 companies whenever a contact is unresolved, which is the normal case for new contacts. Run per item, a 500-item import would decrypt about 500,000 rows.
- **Severity**: Medium
- **Affected area**: CRM database and app CPU during review and import
- **Mitigation**: match sessions load each fallback window at most once per request (review page) or once per job (worker); per-item re-matches use only the indexed hash and plaintext arms. The budget is ~1,000 decryptions per page request and ~1,000 per job.
- **Residual risk**: organizations whose rows predate the blind-index backfill still miss matches older than the newest-500 window. That is the blind-index spec's documented limit, and the user guide links its backfill command. Until the backfill finishes, a domain with a newer hashed company and an older unhashed one outside the window suggests only the newer one, so the default can be a duplicate instead of the canonical company; the review page lets the user pick another company or create the link later.

#### Wrong company association
- **Scenario**: a shared-hosting or reseller domain links unrelated people to one company, or a regional free-mail domain is missing from the defaults.
- **Severity**: Medium
- **Affected area**: CRM data quality
- **Mitigation**: the suggestion is a reviewable default, never silent; the free-mail list can be extended per organization; several companies on one domain are shown for the user to choose from.
- **Residual risk**: users who accept defaults blindly. The confirmation dialog shows link and create counts.

#### Existing company missed because its stored domain is not normalized
- **Scenario**: a company was saved by hand with a URL-shaped domain (`https://acme.com/`, `acme.com/about`). The hash and plaintext arms match only `acme.com`, `www.acme.com` and their `@` variants, case- and whitespace-insensitively, and the company is outside the newest-500 fallback window, where the stored side is normalized.
- **Severity**: Low
- **Affected area**: CRM data quality (a duplicate company is suggested)
- **Mitigation**: the helper queries both `d` and `www.d` on the hash and plaintext arms; the fallback window normalizes the stored side; the suggestion is reviewable, and *Choose another company…* links the existing one.
- **Residual risk**: URL-shaped stored domains of older companies are missed until a domain-normalization backfill exists (recorded in the blind-index spec's changelog by the Phase 1 PR).

#### Consent or scope regression for mail-only tenants
- **Scenario**: adding `Contacts.Read` breaks connect where admin consent is required.
- **Severity**: High
- **Affected area**: `channel-ms365` connect
- **Mitigation**: opt-in flag (D4). With the flag off, the requested scopes are unchanged (TC-003 unchanged). When enabling it, the help text tells admins to add the permission in Entra.
- **Residual risk**: an admin enables the flag without granting the permission in Entra. Users then see an actionable `contacts_scope_missing` or consent error from Microsoft, and mail sync keeps working with the old token until they reconnect. Turning the flag **off** does not remove `Contacts.Read` from users who connected with it on: their stored `requestedScopes` keep it and every refresh re-requests it. If an admin also revokes the Entra grant, refresh fails with a consent error and the mail channel goes to `requires_reauth` until the user reconnects. The help text and user guide say so: to withdraw the permission, turn the flag off, have users reconnect, and only then revoke the grant.

#### Reconnect changes mail behaviour
- **Scenario**: re-consenting resets the mail sync state.
- **Severity**: Low
- **Affected area**: inbound mail
- **Mitigation**: the hub's callback heals the existing channel row in place and does not reset `channelState`, so the mail cursor is preserved.
- **Residual risk**: the hub binds the connection to `auth.orgId` at OAuth initiate (the user's home organization; for a super-admin, the organization selected then), so a multi-organization user can import only while their home organization is selected. The page's `channel_in_other_organization` gate tells the user to switch to their home organization, where the mailbox is connected, instead of importing into the wrong one.

#### Graph throttling or outage
- **Scenario**: 429 or 5xx during fetch or import.
- **Severity**: Medium
- **Affected area**: review page, import job, shared worker slots
- **Mitigation**: the fetch returns `503 provider_unavailable` with `retryAfterMs`. The worker's GETs retry with backoff (3 retries, `Retry-After` capped at 120 s), and an item that still fails gets outcome `failed` with code `provider_unavailable`. After 3 consecutive such items the job stops with job-level `provider_unavailable`, so a sustained outage costs at most a few retry cycles of one worker slot instead of one cycle per item. One Graph GET per imported item is far below Graph's per-mailbox limits.
- **Residual risk**: an outage ends the import early with the remaining items unprocessed; the user re-runs it later, and already imported contacts are skipped as `imported`.

#### Personal data exposure
- **Scenario**: contact data leaks through logs, queue payloads, caches or a cross-tenant query.
- **Severity**: High
- **Affected area**: security/GDPR
- **Mitigation**:
  - logs carry only codes and ids;
  - queue payloads carry only ids;
  - `request_items` is encrypted and cleared when the job ends;
  - responses are `no-store`;
  - every query is scoped by tenant and organization;
  - Graph is called only with the caller's own token;
  - `GET imports/:id` checks ownership.
- **Residual risk**: names and emails shown on the review page are visible to the user who owns the mailbox. That is intended.

#### Permission changes between enqueue and execution
- **Scenario**: a user loses `customers.people.manage` while the job is queued.
- **Severity**: Low
- **Affected area**: authorization
- **Mitigation**: the worker re-loads the ACL from the database with `userHasAllFeaturesWithEntityManager` (no ACL cache, so a role change made in another process is seen at once) and checks features, organization access and that the user is not deleted, failing the job with `permission_revoked`.
- **Residual risk**: a change made after the check, while the job runs, applies only to later imports (the check runs once per job).

#### Storage growth
- **Scenario**: import rows and links accumulate over time.
- **Severity**: Low
- **Affected area**: database size
- **Mitigation**: rows hold ids and codes only; terminal import rows are purged after 180 days; links grow at most with the number of imported people and are removed with them.
- **Residual risk**: links of importers whose user account was deleted remain until the linked person is deleted. They are harmless ids, documented for operators.

#### Strict credential schema on downgrade
- **Scenario**: a tenant config holds `contactsImportEnabled` and the deployment rolls back.
- **Severity**: Low
- **Affected area**: Microsoft 365 integration config parsing
- **Mitigation**: the upgrade note says to remove the key before downgrading, for every tenant that ever saved the Microsoft 365 config on this release (a stored `false` is rejected by the strict schema too): `PUT /api/integrations/channel_ms365/credentials` with the current config minus `contactsImportEnabled` and the secrets sent masked (the route stores the incoming payload as the base, so an omitted key is dropped). The credentials form cannot do it, because it sends back every stored key.
- **Residual risk**: an operator ignores the note. After the downgrade the old release rejects that tenant's client config until the same `PUT` removes the key.

#### Worker slots shared across organizations
- **Scenario**: the worker's slots are shared by all tenants. When every slot holds a running import, new imports wait in the queue for a free slot, and a `pending` job older than 900 s is marked `failed` by the progress sweep.
- **Severity**: Low
- **Affected area**: import latency and the top bar
- **Mitigation**: the slot count is configurable (`OM_CHANNEL_MS365_CONTACTS_IMPORT_CONCURRENCY`, default 4, read at `yarn generate` time, and clamped by `OM_WORKERS_DB_CONNECTION_BUDGET` under `worker --all`, where a value of 1 lets one running import delay every other organization; documented in the package `AGENTS.md` and the user guide). A swept job is revived when the worker starts it (`startJob`, called unconditionally after the lease, moves a stale-swept `failed` job back to `running`). The review page treats a `failed` job whose error message starts with `STALE_SWEEP_ERROR_PREFIX` as not final: it confirms with `GET imports/:id` and trusts `effectiveStatus`. No import is lost to a backlog shorter than 24 hours, because the import row, not the job, is the source of truth, and the organization-wide paths abandon a `queued` row only after that bound; every path uses that same bound.
- **Residual risk**: under sustained saturation the top bar can briefly show a queued import as failed before it starts.

### Operational detection and blast radius

- **Monitoring**: failed or cancelled imports appear in the progress top bar and as `failed` import rows with `error_code`, and the stable `channel_ms365.contacts_*` error codes support alerting. Mail sync is untouched by import failures. The import row, not the job, is authoritative: when a job close call fails after the row's terminal write, the sweep leaves the job `failed` with its stale prefix, so the top bar can show a completed or cancelled import as failed while the review page and `GET imports/:id` show the row's real outcome; the failed close is reported (`reportError`).
- **Blast radius**: a failure affects one user's import job, never other users' data or the mail channel. Throughput is shared: long imports in other organizations can delay an import while all worker slots are busy (see "Worker slots shared across organizations").

---

## Final Compliance Report — 2026-12-02

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/core/src/modules/customers/AGENTS.md`
- `packages/core/src/modules/integrations/AGENTS.md`
- `packages/core/src/modules/data_sync/AGENTS.md`
- `packages/channel-ms365/AGENTS.md`
- `packages/core/src/modules/progress/AGENTS.md`
- `packages/queue/AGENTS.md`
- `packages/events/AGENTS.md`
- `packages/cache/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/shared/AGENTS.md` (i18n, boolean parsing, commands, trusted context, organization scope)
- `packages/core/src/modules/auth/AGENTS.md` (wildcard-aware feature checks)
- `apps/docs/docs/framework/data-integrity/concurrency-locking.mdx` (optimistic locking)
- `.ai/ds-rules.md`, `.ai/ui-components.md` (design system)
- `.ai/qa/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/skills/om-integration-builder/SKILL.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | Link/import tables hold FK ids only |
| root AGENTS.md | Filter by `organization_id`; never expose cross-tenant data | Compliant | All reads scoped; Graph per-user token only |
| root AGENTS.md | External providers in dedicated packages; generic logic in core only when justified | Compliant | Graph code in `channel-ms365`; core gets only free-mail policy + matching (justified in Proposed Solution) |
| root AGENTS.md | Ask before provider-specific preconfiguration outside the provider package | Compliant | None in core |
| root AGENTS.md | Optimistic locking on new user-editable entities/forms | Compliant | Free-mail override has its own version inside the JSON (no false conflicts across settings sections); Phase 3 policy row uses `updated_at`; import rows are not user-editable |
| root AGENTS.md | Never hard-code user-facing strings; DS tokens only | Compliant | i18n keys listed; DS primitives named |
| packages/core/AGENTS.md → API Routes | Routes export `metadata` + `openApi`; custom writes use mutation guards | Compliant | `runRouteMutationGuards` on POST/PUT/DELETE |
| packages/core/AGENTS.md → Encryption | Sensitive columns in `encryption.ts`; reads via `findWithDecryption` | Compliant | `request_items` encrypted, with the map backfilled in the Phase 2 migration; customers data via existing maps |
| packages/core/AGENTS.md → Cross-module coupling | Sanctioned mechanisms + graceful degradation | Compliant | DI service via `tryResolve`, commandBus, event subscriber, widget injection; `crm_unavailable` only for an unregistered service |
| CI module-coupling gate | `yarn check:module-coupling --fail`: capability labels for `optionalRequires`, guard evidence for optional references, `dependsOnModules` on integration specs | Compliant | See Coupling gate under Cross-module touchpoints |
| packages/core/AGENTS.md → Access Control | Features in `acl.ts` + `defaultRoleFeatures`; wildcard-aware checks | Compliant | `channel_ms365.contacts.import` |
| packages/core/AGENTS.md → Events | `createModuleEvents`, idempotent subscribers | Compliant | No new events; one idempotent subscriber |
| customers AGENTS.md | Writes through customers commands | Compliant | `customers.people.create` / `customers.companies.create` |
| packages/ui/AGENTS.md | `DataTable` with stable ids; `apiCall`; `useGuardedMutation`; dialogs `Cmd/Ctrl+Enter` / `Escape` | Compliant | See UI/UX |
| packages/shared/AGENTS.md | i18n helpers, `parseBooleanWithDefault`, trusted command context, `organizationScopeRequiredResponse` | Compliant | Tenant config flag, worker command context, route scope errors |
| auth AGENTS.md (wildcard ACL) | Wildcard-aware feature checks in runtime helpers | Compliant | `userHasAllFeaturesWithEntityManager` in the worker; wildcard-aware `can*` flags in `GET status` |
| concurrency-locking.mdx | Optimistic lock on user-editable writes via the canonical helpers | Compliant | Settings save through `enforceCommandOptimisticLockWithGuards` against a `FOR UPDATE`-locked row; policy row lock |
| .ai/ds-rules.md, .ai/ui-components.md | Semantic status tokens, DS primitives, no arbitrary values | Compliant | `StatusBadge`, `Alert`, `Checkbox`, `Button`; no hard-coded colors |
| core:progress / queue | Long-running work via queue worker + `ProgressJob`; `progressJobId` returned by the start API; long single units call `touchJobHeartbeat`; no page or custom polling loops; idempotent workers; cancellation semantics unchanged; `failJob` then rethrow | Compliant; no-rethrow deviation recorded | No polling loop: a stalled redelivery enqueues at most one delayed re-check, which never re-enqueues. Job-level errors call `failJob` and are not rethrown once the row's terminal write committed: the row is already terminal and `request_items` cleared, so a retry could only exit; when that write did not commit, the error is rethrown and the retry goes through the lease path. Otherwise: `channel-ms365-contacts-import`; `202 { importId, progressJobId }`; the page has no polling loop; cancellation uses the existing `cancelJob` / `markCancelled` semantics; 15 s keepalive (`touchJobHeartbeat` + row touch); `useProgress()` plus one-shot `GET imports/:id`; enqueue failure compensated; abandoned rows reconciled from the row's own state; redelivery is idempotent through the row lease, result entries and pending links |
| packages/core/AGENTS.md → Encryption | New encrypted column on a deployed module ships `buildEncryptionMapBackfillSql` | Compliant | Phase 2 migration |
| packages/shared advisoryLock contract | No I/O outside `txEm` inside `withAdvisoryXactLock` | Compliant | No advisory lock is used; a per-user partial unique index and a row lease, no cross-user serialization (D10) |
| Undoability | Mutations undoable or reversal documented | Compliant | Settings and policy commands define undo; imported records are reversed through attributed, undoable bulk delete (Undo contract explains why per-record undo is not available to the importer) |
| .ai/qa/AGENTS.md | Integration tests for every new API/UI path, self-contained, no live external calls | Compliant | TC table; test seam behind `OM_ENABLE_TEST_CHANNEL_SEEDING` |
| BACKWARD_COMPATIBILITY.md | Contract surfaces additive; migration section; upgrade notes | Compliant | See Migration & BC |
| Pagination rule | `pageSize ≤ 100` | Compliant | |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | `result_items`, counts and statuses match `GET imports/:id` |
| API contracts match UI/UX section | Pass | Gate codes ↔ Alerts; company decisions ↔ request union |
| Risks cover all write operations | Pass | Settings save, import enqueue, worker writes, subscriber, policy save |
| Commands defined for all mutations | Pass | Settings and policy commands with undo; CRM writes via existing commands; import row and links are job/provenance records written by the worker, not user-facing business state |
| Cache strategy covers all read APIs | Pass | No caching by design (`no-store`); policy read per request |

### Non-Compliant Items

- Job-level errors are not rethrown after `failJob` once the row's terminal write committed (progress worker pattern): deliberate, see the core:progress row; they are rethrown only when that write failed.

### Verdict

**Compliant**: Q1–Q6 are decided. Implementation can start with Phase 1 on `main`, which contains [open-mercato/open-mercato#10302](https://github.com/open-mercato/open-mercato/pull/10302).

---

## Changelog

### 2026-12-02 — Initial specification
- Scoped a selective, read-only import of Outlook contacts into `customers`.
- Generic free-mail policy and matching go in core `customers`; Graph access, review page, import worker and link table go in `channel-ms365`.
- Three phases. Phase 2 has an opt-in `Contacts.Read` flag, live review with no staging, a queued import with per-item transactions, and a provider-owned link table instead of `SyncExternalIdMapping`.
- Q2–Q6 decided as proposed (Q6: option (a), one spec). Q1: the spec ships now; the Phase 1 implementation builds on the blind-index implementation [open-mercato/open-mercato#10302](https://github.com/open-mercato/open-mercato/pull/10302) (merged), which ships `normalizeDomains`, `findCompaniesByDomains` with `d` / `www.d` variants, and the hash arm of `findPeopleByAddresses`. The coordination note in the blind-index spec's changelog lands with the Phase 1 PR.

### 2026-12-04 — Aligned with the Phase 1 and Phase 2 implementations
- Match session: the people window loads on the first call that leaves an email unresolved; companies are ordered by the owning entity's `created_at`; stored URL-shaped domains keep the form they were written in.
- Input bounds: 20 raw emails per candidate, 320 characters per address, 200 characters per business domain; the indexed arms' 500-row cap is shared by all domains of one call.
- Business domains: trailing dots and leading `www.` labels are stripped, and the free-mail check runs before `excludeDomains`.
- Free-mail settings: field errors carry translated messages; Phase 1 i18n keys and validator names listed.
- Import outcomes: `skipped_unreadable` added; i18n namespaces `outcomes.*`, `codes.*`, `companyOutcomes.*`, `errors.*`; a command interceptor's 4xx rejection is classified like a `CrudHttpError`.
- `GET imports/:id` filters person and company data by the customers view features for every caller, the owner included; `contactId` may not consist of dots only.
