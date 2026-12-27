# CRM interaction recency

**Date:** 2026-10-22 · **Status:** In implementation — contract 2026-12-19 (see [Implementation contract](#-implementation-contract--2026-12-19)) · **Issue:** [#7700](https://github.com/open-mercato/open-mercato/issues/7700)

## 📝 TLDR

Show when a person, company or deal was last contacted using the latest completed call, email or meeting visible to the current viewer. Compute the value from canonical interactions at read time so reopening, deleting, relinking, editing occurrence time and undo immediately produce the correct result. Do not count notes/tasks, substitute record modification time, or disclose the occurrence of private email through a globally shared timestamp.

## Resolved assumptions (autonomous defaults)

| ID | Question | Default and rationale |
|---|---|---|
| R1 | Does recency include private emails the caller cannot read? | No. Use exactly the existing interaction visibility policy, including author, conversation-share and shared-channel access. Privacy cannot be weakened by aggregation. |
| R2 | Does the computed field require a physical column? | No. Add a nullable computed API field backed by a batched query. One persisted value cannot represent different viewers' authorized sets. |
| R3 | Are filtering and sorting required in Phase 1? | Display and export only. The issue requests a computed timestamp, not recency segmentation; a sortable/filterable projection is a separately designed extension. No page-local sorting that pretends to be global. |
| R4 | What counts as completed? | Canonical `done` and defensive legacy `completed`, with real `occurredAt`; canceled, planned, custom-open and undated rows never count. |
| R5 | Do indirectly related interactions count? | No. Person/company uses exact `entityId`; deal uses exact `dealId`. Participants, linkedEntities JSON, company memberships and hierarchy do not imply contact. |
| R6 | What about legacy activity tables? | Read canonical `CustomerInteraction` only. Existing activity/todo command bridges already write canonical rows. Do not infer completion from an API compatibility projection that substitutes scheduled time. |

## 📝 Overview and Problem Statement

At audited HEAD `0c886d0a14c02106ff2abc9728be36c04c5a2ccd`, `CustomerInteraction` has `status`, `occurredAt`, `scheduledAt`, `entity` and nullable `dealId`; customer entities/deals have no last-contacted field. `interactionStatus.ts` distinguishes open/terminal status, but its terminal set includes canceled. `mapInteractionRecordToActivitySummary` can substitute `scheduledAt` for missing `occurredAt`; that display adapter is not evidence that a contact happened.

HubSpot's [contact property documentation](https://knowledge.hubspot.com/properties/hubspots-default-contact-properties) separates last contacted, last activity and last modified. A [community report about modification timestamps](https://community.hubspot.com/t/reporting-on-last-modified-and-updates/102345) illustrates how routine workflow updates make modification time an unreliable proxy for the business event someone wants to report. These sources support separating meanings; the exact qualifying types here come from #7700.

As a rep, I need a correct last-contact date alongside the next planned interaction. As an email owner, I need hidden correspondence to remain hidden even when colleagues view contact summaries. As an operator correcting a wrongly linked meeting, I need both affected records' dates to reflect the correction immediately.

## 📝 Proposed Solution

Introduce one customers-local batch query service/helper used by list/detail response composition. Its input is validated entity or deal IDs plus trusted tenant/org/viewer context; its output is a map of ID to nullable ISO timestamp. It selects no titles, bodies, addresses, recipients or other message content. APIs enrich their normal authorized records after shared caching and ordinary pagination.

The query computes `MAX(occurred_at)` over records satisfying all of:

1. Same trusted tenant and permitted organization, `deleted_at IS NULL`.
2. `interaction_type IN ('call','email','meeting')`.
3. `status IN ('done','completed')`; do not call the broader terminal-status helper.
4. `occurred_at IS NOT NULL AND occurred_at <= requestNow`.
5. Exact requested `entity_id` or `deal_id` association.
6. The existing authorized email visibility predicate, including current conversation-share and shared-mailbox grants.

Use one captured UTC `requestNow` for the whole response; date rendering uses the user's locale/timezone. Future-dated completed records remain excluded until their recorded occurrence time is reached or corrected. This does not tighten existing interaction-write validation or rewrite old records. Null means no qualifying contact visible to this caller, not a claim that the business has never contacted the customer.

Rejected alternatives: updating a stored global maximum can expose private mail and becomes wrong on delete/reopen/relink; relying only on `customers.interaction.completed` misses imported already-completed rows, general PUT, direct integration writes and undo; an event-maintained per-user projection multiplies privacy invalidation and storage. Read-time aggregation is the smallest correct first release.

## 📝 Architecture

All domain code stays in customers, primarily a new `lib/interactionRecency.ts` plus existing route response composition. Reuse the email visibility rules through a dedicated relational variant, `applyRelationalEmailVisibilityFilter`, that evaluates conversation shares and shared mailboxes inside the aggregate (IC2), together with realm feature authorization, and trusted organization-scope resolution. API keys have no personal author bypass. The reserved `customers.email.view_private` feature remains inert; no admin bypass is introduced.

For records in an organization where the caller lacks `customers.interactions.view`, the field is absent from the response and the UI shows nothing; `null` means authorized with no visible qualifying contact. Existing person/company/deal view permissions still authorize the surrounding record. This additional read check never blocks an otherwise authorized parent record response. A wildcard-aware feature helper is mandatory. All-org selections check the feature per record organization and pair each result with the record's exact organization, not the actor's arbitrary default organization (IC2–IC3).

Each aggregate covers at most 100 parent IDs; list pages hold at most 100 parents and exports are processed in chunks of 100 (see IC3). Pair each parent ID with its organization in SQL and take its latest qualifying row, evaluate conversation shares and shared mailboxes in the same statement, and return `null` for authorized IDs without qualifying rows. No N+1 loop and no ORM load of every interaction. Parent existence/access is established by the caller's regular record read before invoking the helper. Bind parameters; never interpolate identifiers or values from request text.

Privacy must be applied before `MAX`, not after taking the newest row. Otherwise a hidden newest email can mask an older visible meeting or leak its date. Conversation-level grants are matched per interaction row on its person and author, exactly as canonical interactions do; deal pages must not infer a grant merely from company/deal membership.

### Response caching and freshness

No cache of recency is introduced. Compose it after any shared parent payload cache is read, and ensure the cached object is copied before adding the field. Never mutate and re-store a shared cached object with caller-specific data. Detail routes with an early cached-response return must be refactored to route both hit and miss through the same final authorized enrichment. List responses are composed by a GET wrapper after the factory has read or stored its cache, and exports by an export-only `afterList` (IC4); test the real hit path, not only the query helper.

If the existing hook point occurs before serialization/caching, wrap the route's final response composition locally rather than broadening shared factory contracts. Parent responses remain private/no-store at the HTTP boundary for this caller-specific field. Optional future caching must key on principal, scope and live visibility state and requires a separate design; a short TTL alone is not authorization.

The next request reflects committed interaction edits and changed sharing grants. Person and company detail pages (v1 and v2) reload the full record after an activity change in their activity section; v1 people gains that reload, which it lacked. An undo performed while the activity section is unmounted gets a page-level fallback that runs the same reload. The deal page's `useDealActivities` success path refreshes activities only; it gains one targeted refresh that re-reads the deal and merges only its last-contacted value, ordered against the page's full loads (IC8). Cover create, completion/status/time/link edits, delete and undo. Reuse existing callbacks/query invalidation and await the authoritative parent refresh; do not optimistically infer recency from the one edited row. Off-page sharing changes become visible on the next record fetch under existing navigation behavior. There is no new event or queue dependency. The [completion-event reliability spec](2026-07-20-customer-interaction-completion-event-reliability.md) is relevant but unimplemented at the baseline; this feature does not assume that it has shipped or that completion events are exactly once.

## 📝 Data Models

| Logical owner | API field | Definition |
|---|---|---|
| Person/company list item | `last_contacted_at` | Nullable ISO-8601 UTC timestamp, computed from authorized exact-entity interactions. |
| Person detail `person` / company detail `company` | `lastContactedAt` | Same computed timestamp and semantics. |
| Deal list/detail | Existing route naming convention: list `last_contacted_at`, detail `deal.lastContactedAt` | Exact `deal_id` contacts only. |

There is no new mutable entity, physical timestamp column, foreign key, default backfill or manual override. Computed metadata is never accepted in POST/PUT payloads: an explicitly supplied `lastContactedAt` or `last_contacted_at` is never applied. Deals report it in `ignoredFields`; the people and companies command schemas strip it (see IC5).

Add two partial indexes to canonical interactions: `(tenant_id, organization_id, entity_id, occurred_at DESC)` and `(tenant_id, organization_id, deal_id, occurred_at DESC)`, each restricted to non-deleted completed (`done`/`completed`) call/email/meeting rows with non-null `occurred_at`; the deal index also requires non-null `deal_id`. Include only stable predicates, not `now()`. Name new indexes uniquely and keep existing ones. Migration and snapshot follow repository tooling; adding a computed field does not fabricate historical events.

Timestamp/status/reference queries select no encrypted content; all parent display-name reads still use decryption helpers. The timestamp itself is personal interaction metadata, so its access matches the underlying interactions. Do not add it to tenant-global search documents, public webhooks, portal APIs, AI tool schemas or projections (see IC4), or shared analytics as part of this change.

## 📝 API Contracts

Add the fields above to `GET /api/customers/people`, `/companies`, `/deals` and their existing `[id]` detail routes, plus their normal authenticated exports. Keep route URLs, response envelopes, existing fields and CRUD guards unchanged. Update `openApi` schemas with explicit read-only/nullable/date-time documentation and the caller-visible scope statement. List enrichers return one output per input in the original order.

This release adds no filter/sort key. Hide sorting/filter controls for the new column; attempts to use the newly named `sortField=lastContactedAt`/`last_contacted_at` or recency filter keys return translated 400 unsupported-field errors. Existing valid sorting/filtering/counts stay unchanged. Export produces the same caller-visible dates as the corresponding list and cannot bypass recency authorization.

If the aggregate query or visibility lookup fails, return a translated 500 for that read, not a misleading `null`/older cached date (IC7). The frontend uses its normal error/retry state; logging contains sanitized operation/scope diagnostics without contact IDs, email metadata or error messages. The catch also reports to telemetry under repository policy, with a sanitized error and a stable code (IC7).

## 📝 UI/UX and Frontend Architecture Contract

Person, company and deal detail summaries display Last contacted next to Next interaction where that concept is present. Render `—` for null and nothing when the field is absent, with help text saying that only completed calls, emails and meetings visible to the viewer count. A timestamp is read-only and never makes the form dirty. Lists gain an optional display-only date column, not a default extra required column. Create/edit forms do not add an input.

| Surface / client ledger | Boundary and rationale |
|---|---|
| Existing person/company/deal detail clients | Continue rendering fetched data in existing summary components; no new top-level client root. Existing client roots are retained legacy exceptions. |
| Existing list clients | Add formatted optional column metadata to current `DataTable`; no new stateful root or provider. |
| `LastContactedFact` | Leaf rendered inside the existing detail headers/highlights (IC8); it adds no `use client` root, provider or form state. |

Use current locale date helpers, semantic text tokens, `LoadingMessage`/`ErrorMessage`, and all five i18n locales. No heavy dependencies, polling loop, new global bootstrap/provider, or custom graph. Route hydration must remain clean. Require `yarn check:client-boundaries`, a production bundle diff with zero new dependency chunks and at most 3 KiB gzip route growth, and a query-profile sample for 100 parents/100,000 interactions. Target one aggregate per 100 parents per response (IC3), with warm aggregate p95 below 150 ms on the documented benchmark environment; if exceeded, improve indexes/query shape before enabling the field, rather than caching private results globally.

## 📝 Migration and Backward Compatibility

All fields are additive nullable read results. No existing column is renamed/removed and no historical `updated_at`, scheduled time or task completion is reinterpreted as a contact date. `/api/customers/activities` and deprecated activity command bridges stay functional. Legacy `customer_activities` records that have not been migrated to canonical interactions are not silently assigned a completion status; the existing interaction-unification migration remains their upgrade path, and the UI help/docs disclose canonical-only coverage.

No command's undo payload changes. Update, complete, cancel, delete, restore and relink already mutate the canonical source; the next authorized read recomputes the result. Rollback before the field ships in a release removes the enrichment and leaves the additive indexes intact; after release the field is a published contract and is kept (see IC11). No database migration is applied during the design PR.

## 📝 Edge Cases & Failure Scenarios

Canceled calls with an old `occurredAt` do not count. Completing a task does not count. A completed contact with null time is excluded; `createdAt`, `updatedAt` and `scheduledAt` are never substitutes. A deal's interaction may also advance its explicit person/company entity, but other linked people/companies receive no synthetic contact. Editing the latest timestamp backward can expose the prior maximum. A private email newer than a public meeting is visible only to permitted viewers; API-key/admin access follows the same policy as interaction lists. Changing a shared channel to private removes its hidden date on the next request.

## 📝 Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
|---|---|---|---|
| Timestamp leaks hidden email existence | High | Filter before aggregation; same policy and after-cache enrichment; author/admin/API-key matrix tests. | Viewer-visible timestamps can differ, documented deliberately. |
| Canceled/task/future activity counted | High | Exact type, success-status and occurred-time predicates. | Bad imported metadata may require source correction. |
| Shared cached detail bypasses privacy | High | Hit/miss converge through authorized final enrichment; copy cached objects; no-store HTTP. | Must test actual route wrappers. |
| Large history causes list latency | Medium | Two scoped partial indexes, batched aggregate and benchmark gate. | Recency sorting/segmentation deferred. |
| Operators interpret null as never contacted | Medium | Explicit visible/canonical scope in labels/docs. | Historical legacy-only records need canonical migration. |

## 🧪 Integration and Test Coverage

Every changed GET/list/detail/export route receives self-contained API coverage for the three parent kinds, tenant/org isolation, missing interaction permission, wildcard grants, and same data on cache hit/miss. Assert source types, `done`/`completed`, canceled/planned/custom statuses, null/future/tied dates, no task/note fallback, direct deal linking, and bounded pagination order/count preservation. Assert write attempts are never persisted (deals report them in `ignoredFields`; people/companies strip them, IC5), and unsupported sort/filter keys return 400.

Privacy fixtures include owner, coworker, admin, API key, conversation share, shared mailbox, private mailbox under the same owner, and a grant/channel privacy change between two cached parent reads. Mutation tests exercise canonical POST as completed, generic PUT, complete/cancel endpoints, delete, relink, occurrence correction and command undo/redo; each must change only the correct parent's next read. Compatibility `/activities` writes are tested through their bridge; legacy rows alone never fabricate completed evidence.

Browser tests load people/companies/deals lists and detail pages, enable the optional column, verify locale formatting/null help and permission hiding, mutate an interaction and observe summary refresh, and exercise query failure/retry. Fixtures are created per test and cleaned up; no seeded data or live email provider is required.

## 🧭 Implementation contract — 2026-12-19

Baseline: `main` @ `48868b828d164c348fd7a8d7bca49f537687a47c`. Since this spec was drafted, sibling #7700 capabilities merged (creator provenance #10998, company hierarchy #11578, deal types #11906, company relationship types #11868, company identifiers #12656); contact points (#12033) and relationship health (#13285) are open PRs and are NOT on the baseline. Recency depends on none of them. Where this section is more specific than the text above, this section governs. It was revised after three specification-review councils (IC13 lists what changed).

### IC1 — Baseline facts the implementation must honor

- **Live detail pages are v2.** Person and company list rows navigate to `backend/customers/people-v2/[id]` and `backend/customers/companies-v2/[id]` (headers `PersonDetailHeader` / `CompanyDetailHeader`). The v1 pages `people/[id]` and `companies/[id]` (`PersonHighlights` / `CompanyHighlights`) remain routable. The deal detail page is `deals/[id]` (`DealDetailHeader`, `ActivitiesSection`, `useDealActivities`). `CreatedByFact` (creator provenance) already renders in all five places with a `header` / `highlight` variant. It is the layout pattern to follow.
- **Detail refresh today.** The v1 person and company pages (`onDataRefresh={loadData}`) and the v2 person and company pages (`onChanged={loadData}`, `onDataRefresh={loadData}`, `onDataReload`) already reload the full record after activity changes. The deal page does not: `useDealActivities` mutations refresh only the activity list.
- **Dispatcher.** `apps/mercato/src/app/api/[...slug]/route.ts`:
  - answers 401 for a missing principal and 403 for missing `requireFeatures` (via `rbacService.userHasAllFeatures`) before any route handler runs;
  - calls handlers as `handler(req, { params, auth })`. That `auth` is the caller's own identity: its `tenantId` is the actor's tenant, not a tenant a superadmin selected.
- **Factory request context.** `makeCrudRoute` resolves its own container and organization scope per request and passes `afterList` a ctx whose `auth.tenantId` is the scope's effective tenant (a superadmin's selected tenant included) and whose `request` is the very `Request` object the route's exported GET received (the factory never re-wraps it). The list query binds that tenant.
- **Record access.** `resolveRouteRecordReadGuard(container, { request, auth })` builds its subject from the ROUTE's feature context: `getRouteFeatureContext(request).requireFeatures` and `effectiveOrganizationId`. On the people/companies/deals routes that is the parent's view feature, not `customers.interactions.view`. An explicit subject is built with `buildAccessSubject({ auth, requiredFeatures, effectiveOrganizationId })` (`lib/access/subject.ts`) and a guard with `createRecordReadGuard(container, () => subject)` (`lib/access/route.ts`).
  - Field-level policy is a separate hook, `guard.access.fieldHook.validateQuery(entityId, subject, { filter, sort, group, aggregate, search })`. `api/deals/aggregate/route.ts` (`canAggregateDealFields`) is the precedent for aggregates.
  - A test-only provider exists: `lib/testing/recordAccessFixture.ts`, registered only when `OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE=1`. It governs principals holding a role matching `RAF-GOVERNED-%` (deal rows and `value_amount`) and is exercised by the gated suites in `__integration__/record-access/`.
- **Detail routes load the record before the cache.** `people/[id]` (access check at `route.ts:532`), `companies/[id]` (`:503`) and `deals/[id]` (`:410`) load the parent entity and check access before reading their detail cache; they derive the detail tenant from the loaded record (`person.tenantId ?? auth.tenantId`). Every 200 is then composed through `enrichCustomerDetailResponse` (`lib/detailResponseEnrichment.ts`), which returns early when no enrichers are registered or `organizationId` is null and swallows RBAC errors.
- **List cache and exports.**
  - `people`, `companies` and `deals` are `makeCrudRoute` list routes.
  - The factory runs `hooks.afterList` on a cache hit (over a `safeClone`), on a miss BEFORE it stores the payload (so anything `afterList` adds would be cached), and once over the full export item set.
  - Export requests (`normalizeExportFormat(format)` naming a format the route offers) never use the list cache. Export columns are the union of item keys (`ensureColumns`) unless a route passes a column hint. A JSON export is a top-level array.
  - The deals route wraps `crud.GET` with its `findDealListQueryContradiction` check (`deals/route.ts:848-856`).
  - Route-level cache tests with `ENABLE_CRUD_API_CACHE=true` and a stubbed cache exist: `deals/__tests__/route.associationPermissions.test.ts`, `people/[id]/__tests__/cache.test.ts` and `deals/[id]/__tests__/cache.test.ts`.
- **List items' organization.** people and companies list `organization_id` in `list.fields`. Deals items carry `organization_id` or `organizationId` (its `afterList` reads both).
- **Interactions share their parent's organization.** An interaction's `organization_id` equals the organization of its `entity_id` parent, and of its deal when `deal_id` is set.
- **Visibility helpers today.**
  - Conversation shares are team-wide grants `(tenant, organization, person_entity_id, owner_user_id)` in `customer_email_conversation_shares`, indexed by `customer_email_conv_shares_lookup_idx`. `listGrantsForViewer` caps at 500; `listGrantsForViewerOnPerson` is uncapped.
  - `loadSharedChannelRows` reads `CommunicationChannel` (owned by the `communication_channels` module, table `communication_channels`, nullable `organization_id`, `user_id` owner, `visibility`, `deleted_at`) by string class name. It filters on tenant, organization `$in`, `deletedAt: null` and `visibility: 'shared'`, caps at 500 and catches every error as `[]`. `channelIdsForViewer` drops rows whose `userId` equals the viewer.
  - API-key and anonymous viewers get no grants and no channels.
  - `applyEmailVisibilityFilter`, `applyEmailHiddenFilter` and `buildEmailVisibilityMikroFilter` share `ApplyEmailVisibilityFilterOptions` and must stay mutually consistent.
- **Writes.** Deals POST/PUT go through `parseScopedCommandInput` → `guardWriteBody`, which never applies a key outside the schema and reports it in `ignoredFields`. People and companies POST/PUT use command `actions` with `rawBodySchema` and parse through non-strict `z.object` schemas (`personCreateSchema`, `personUpdateSchema`, company equivalents): an unknown key is stripped silently and not reported.
- **Error reporting rule.** `.ai/review-checklist.md` §23: every non-rethrowing catch reports, with a stable `code`, and no PII or record payload in the reported message or attributes. §24–25: handlers use the dispatcher's `ctx.auth`, and there is no `createRequestContainer()` in `lib/` helpers.

### IC2 — Recency module (`lib/interactionRecency.ts`)

- Constants:
  - `LAST_CONTACT_INTERACTION_TYPES = ['call', 'email', 'meeting']`;
  - `LAST_CONTACT_COMPLETED_STATUSES = ['done', 'completed']` (never `TERMINAL_INTERACTION_STATUS_LIST`, which includes `canceled`);
  - `LAST_CONTACT_CHUNK_SIZE = 100`;
  - `LAST_CONTACT_REQUIRED_FEATURE = 'customers.interactions.view'`.
- **Visibility predicate (one statement).** A new export in `lib/visibilityFilter.ts`, `applyRelationalEmailVisibilityFilter(query, { currentUserId, sharedChannelRelation })`, is used only by recency. `ApplyEmailVisibilityFilterOptions` and the three existing functions are unchanged, and their compiled SQL stays byte-identical. Both functions build their base arms through one internal helper that `applyEmailVisibilityFilter` is refactored to use without changing its output. The arms are OR-ed:
  - the base arms: not email; `visibility` null; not `private`; author = `currentUserId` when non-null;
  - when `currentUserId` is non-null, the conversation-share arm: `EXISTS (SELECT 1 FROM customer_email_conversation_shares AS ces WHERE ces.tenant_id = customer_interactions.tenant_id AND ces.organization_id = customer_interactions.organization_id AND ces.person_entity_id = customer_interactions.entity_id AND ces.owner_user_id = customer_interactions.author_user_id AND ces.deleted_at IS NULL)`;
  - when `currentUserId` is non-null and `sharedChannelRelation` is non-null, the shared-mailbox arm: `EXISTS (SELECT 1 FROM <channel table> AS cc WHERE cc.<id> = customer_interactions.channel_id AND cc.<tenant_id> = customer_interactions.tenant_id AND cc.<organization_id> = customer_interactions.organization_id AND cc.<visibility> = 'shared' AND cc.<deleted_at> IS NULL AND cc.<user_id> IS DISTINCT FROM :currentUserId)`.
  An API-key viewer (`currentUserId` null) gets the base arms only, matching the existing loaders.
- **Channel relation (optional module).** `resolveSharedChannelRelation(em)` (new, `lib/conversationShares.ts`) returns `null` when `em.getMetadata().find('CommunicationChannel')` is undefined (the module is disabled; fail-closed, as today's `[]`). Otherwise it returns `{ table, columns: { id, tenantId, organizationId, visibility, deletedAt, userId } }`, read from that metadata (`tableName`, each property's `fieldNames[0]`). A missing expected property throws an `[internal]` error. No `communication_channels` identifier is hard-coded, nothing is imported from that module, and no ORM relation is added. The shared-mailbox arm pairs each channel with the interaction's own organization, so a channel never authorizes rows of another organization (stricter than, never wider than, the canonical id list).
- `resolveLastContactAccess({ container, auth, request, em, tenantId, target, organizationIds })`, called once per response, returns `{ allowedOrganizationIds, viewerUserId, accessPredicate, sharedChannelRelation }`. `tenantId` is the tenant the parent read used (IC4):
  1. For each distinct organization, `rbacService.userHasAllFeatures(auth.sub, [LAST_CONTACT_REQUIRED_FEATURE], { tenantId, organizationId })`. This is the dispatcher's realm path: wildcard-aware, with `api_key:` principals and API-key restrictions.
  2. If no organization is allowed, return immediately with no further work.
  3. The interaction-read subject: `buildAccessSubject({ auth, requiredFeatures: [LAST_CONTACT_REQUIRED_FEATURE], effectiveOrganizationId: routeContext ? routeContext.effectiveOrganizationId : undefined })`, where `routeContext = getRouteFeatureContext(request)`. This is the subject `resolveRouteAccessSubject` would build for this request, but with the interaction feature in place of the parent route's. Then `guard = createRecordReadGuard(container, () => subject)`.
  4. Field policy, mirroring `canAggregateDealFields`: when `guard.isActive` and `guard.access.fieldHook` applies to `E.customers.customer_interaction`, call `validateQuery(E.customers.customer_interaction, subject, { filter: ['interaction_type', 'status', 'occurred_at', <entity_id|deal_id>], sort: ['occurred_at'], group: [<entity_id|deal_id>, 'organization_id'], aggregate: ['occurred_at'], search: [] }` (the statement sorts by `occurred_at` and the response reveals a per-parent maximum, so all three uses are declared)`. An `AccessFieldQueryDeniedError` makes `allowedOrganizationIds = []` (the field is absent everywhere, the same signal as a missing feature); any other error propagates. A subject that cannot be built (`null`) with an active guard also yields `[]`.
  5. `accessPredicate = await guard.rowPredicate(E.customers.customer_interaction, 'customer_interactions')`.
  6. `viewerUserId = auth.isApiKey ? null : auth.sub`.
  7. `sharedChannelRelation = resolveSharedChannelRelation(em)`.
  Every rejection propagates.
- `loadLastContactedAt({ em, target: 'entity' | 'deal', parents, tenantId, access, requestNow })`:
  - `parents` are trusted `{ id, organizationId }` pairs from records the caller was already authorized to read;
  - it returns `Map<string, string | null>` (ISO-8601 UTC) holding an entry ONLY for parents whose organization is in `access.allowedOrganizationIds`. Other parents get no entry and cause no query. Malformed ids are ignored.
- Allowed parents are deduplicated and chunked into at most `LAST_CONTACT_CHUNK_SIZE` ids regardless of organization. Each chunk runs exactly one Kysely statement on `em.getKysely()` (the request's EM, no fork; Kysely does not touch the identity map). The statement is a per-parent latest-row lookup, the maximum computed as a top-1 index probe:
  - `FROM unnest(:chunk ids::uuid[], :their trusted organizations::uuid[]) AS last_contact_parents(parent_id, organization_id)`;
  - `INNER JOIN LATERAL (SELECT occurred_at FROM customer_interactions WHERE …  ORDER BY occurred_at DESC LIMIT 1) AS latest ON true`, selecting `parent_id`, `organization_id` and `latest.occurred_at AS last_contacted_at`;
  - the lateral subquery holds `tenant_id = :tenant`, `organization_id` and `<entity_id|deal_id>` equal to the pair's columns, `deleted_at IS NULL`, the type and status constants, `occurred_at IS NOT NULL AND occurred_at <= :requestNow` (deal target also `deal_id IS NOT NULL`);
  - `access.accessPredicate` when non-null, inside the subquery;
  - `applyRelationalEmailVisibilityFilter` with `currentUserId = access.viewerUserId` and `access.sharedChannelRelation`, inside the subquery.

  Each probe walks the matching partial index (IC6) from the newest row and stops at the first visible one, so the cost scales with the page, not with interaction history. The statement's low planner cost also keeps PostgreSQL's JIT compiler from engaging: the earlier `GROUP BY parent, organization` form measured 336 ms p95 on population A, 320 ms of it JIT compilation. A parent's value comes only from its own trusted `(id, organizationId)` pair; a kept parent without a row maps to `null`. All values are bound parameters. No encrypted or content column is read.
- Neither function calls `new Date()`: `requestNow` is captured once per response by the composing call site, immediately before its first recency statement. Errors propagate; neither returns `null` because of a failure.
- The existing grant and channel loaders and their callers are not changed.

### IC3 — Scope rules, statement budget, consistency

- List and export parents come from the factory's authorized result items: `id` plus the item's organization (`organization_id`, or `organizationId` where the route emits that). An item without a string organization gets no value (key absent). Detail uses one parent: the `id` and `organizationId` of the entity the route loaded for its access check (IC1), never the request's selected organization.
- Statements per response: `ceil(allowed parents / 100)` aggregates, independent of the number of organizations, and nothing else on the database. In addition:
  - one `userHasAllFeatures` call per distinct organization;
  - one record-access predicate resolution;
  - one field-policy validation when a field hook applies.

  A JSON list page holds at most 100 parents; an export holds at most the factory's export cap.
- No admin, super-admin or `customers.email.view_private` bypass of the email predicate (v1 strict owner-only stays).
- **Consistency.** Grants, mailbox sharing, interactions, the access predicate and the visibility columns are evaluated in the same statement, so each chunk is internally consistent. An export spanning several chunks reads each chunk in its own statement, exactly as the factory reads each export page in its own query. A grant or mailbox change committed between chunks can apply to later chunks only. This matches export paging today and is listed in IC12.
- **Record-access subject.** One predicate per response, built for the interaction read with the request's effective organization. That is the same subject a canonical interaction read (`/api/customers/interactions`) builds in the same request scope. A provider whose decisions differ by organization applies them through the predicate's own SQL, as it does for canonical reads.
- **Divergence from capped canonical reads.** Recency is exact for grants and shared mailboxes. Canonical multi-person reads use the 500-capped grant and channel loaders, which under-show (fail-closed, logged) for a viewer with more than 500 grants or more than 500 shared channels in scope. The person page's grant loader is uncapped, but its shared-channel list still uses the capped loader. For such viewers a canonical read may hide an email that recency counts. Accepted and documented.

### IC4 — Where recency is composed (never cached)

- **Response shape.** The field is present only where the caller holds `customers.interactions.view` in the record's organization (and the field policy allows the aggregate): list and export items `last_contacted_at`, detail `person.lastContactedAt` / `company.lastContactedAt` / `deal.lastContactedAt`. The value is an ISO string, or `null` when no qualifying contact is visible. Otherwise the key is absent. Absence is the trusted, per-record "not available" signal the UI uses.
- **Export serialization.** JSON exports keep the three states (string, `null`, absent key) under the exporter's header label for the column (`Last Contacted At`), the naming every default-export column already gets. Tabular exports (`csv`, `xml`, `markdown`) render the column through `ensureColumns`' union of keys: the column exists when at least one exported row is authorized; `null` and absent both serialize as an empty cell; an export with no authorized row has no column. A denied row's cell therefore never differs from an authorized-empty one in tabular formats, which discloses nothing.
- **JSON list (people, companies, deals).** Each route wraps the GET it exports today: `GET = withListLastContactedAt(currentGet, { target })`. For deals, `currentGet` is the existing handler that runs `findDealListQueryContradiction` before `crud.GET`. The wrapper (new, `lib/interactionRecencyHttp.ts`):
  1. Rejects unsupported recency query keys with 400 (IC5). The dispatcher has already authenticated and authorized the caller, so the order cannot turn a 401/403 into a 400.
  2. Awaits `currentGet(request, ctx)`.
  3. Adds only the cache headers and returns, without reading the body, when the response is an export download (`Content-Disposition: attachment`, which the factory sets on every export). The wrapper decides from the factory's response, not from the query, so a repeated or unoffered `format` value, which the factory serves as a plain list, is composed like any list. It does the same when the response is not 2xx or not JSON.
  4. Otherwise parses a copy of the JSON. If there is no `items` array, it returns as in step 3.
  5. Takes the factory's own context for this request: each route's `afterList`, on a non-export call, records `{ auth: ctx.auth, container: ctx.container }` with `rememberLastContactContext(ctx)` in a module-level `WeakMap` keyed by `ctx.request`; the wrapper reads and deletes it with `takeLastContactContext(request)`. Tenant = that `auth.tenantId` (the tenant the list query bound), `em` = that container's `em`. The wrapper never calls `createRequestContainer()` or `getAuthFromRequest()`, so the request resolves its container and identity once. If no context was recorded (a 2xx JSON list produced without `afterList`), the wrapper returns the response without the field, logs a warning and reports `customers.interaction_recency_context_missing` (fail-closed: no value is invented).
  6. Calls `resolveLastContactAccess` and `loadLastContactedAt`, and sets `last_contacted_at` on each item that has a map entry, keeping the original order and count.
  7. Returns `NextResponse.json(body, { status })` with the original headers except `content-length`, `content-encoding` and `etag`, plus `Cache-Control: private, no-store` and `Vary: Cookie, Authorization, X-Api-Key`.

  The factory stored its cache entry before the wrapper ran, so no cache ever contains the value. `metadata`, `openApi` and the POST/PUT/DELETE exports are unchanged.
- **Export composition (factory, additive).** On its export path only, the factory passes `exportFormat: requestedExport` in the `afterList` hook context (new optional field of the hook ctx type; the JSON hit and miss calls are unchanged). Each route's `afterList` computes recency only when `ctx.exportFormat` is set, using `ctx.container`, `ctx.auth` (tenant `ctx.auth.tenantId`) and `ctx.request`; otherwise it only records the context for the wrapper. A JSON list never reaches recency through `afterList`, and an export never reaches it through the wrapper, so each request computes recency exactly once.
- **Detail (person, company, deal).** `composeCustomerDetailResponse(payload, recordKey, { request, auth, container, em, record: { id, organizationId, tenantId }, enrichment })` (new, `lib/interactionRecencyHttp.ts`) replaces every `NextResponse.json(await enrichCustomerDetailResponse(...))`: cache hit, cache miss, and the company `respond`. `record` is the entity loaded for the access check (IC1); its `tenantId` (the route's existing detail tenant) is the recency tenant. `enrichment` is the exact argument object those call sites pass today, forwarded unchanged; the recency organization is never taken from it. The composer:
  - runs `enrichCustomerDetailResponse(payload, recordKey, enrichment)` unchanged;
  - sets `<recordKey>.lastContactedAt` on a structured clone when allowed;
  - returns JSON with the no-store headers.

  `auth`, `container` and `em` are the ones the route handler already holds.
- `openApi` for the six routes documents the field as read-only, optional, nullable `date-time`: "latest completed call, email or meeting visible to the caller; null when none is visible; absent when the caller lacks `customers.interactions.view` in the record's organization". The six GETs also document the translated recency 500 (IC7), and the three lists document the unsupported sort/filter 400 (IC5); the deals list folds it into its existing 400, because the generator keys responses by status.
- **AI exposure (replaces the Data Models wording).** No AI tool, tool schema, AI-pack projection or agent prompt is added or changed to carry the field. These routes' responses are HTTP API contracts. Any client that calls them with the caller's own credentials, including a generic tool that performs authenticated HTTP requests, receives the same response the UI receives. That is not an AI-tool exposure.

### IC5 — Writes and unsupported query keys

- **Writes.** No write code changes. Nothing is persisted on any path:
  - deals POST/PUT: `guardWriteBody` reports `lastContactedAt` / `last_contacted_at` in `ignoredFields` (existing behavior);
  - people and companies POST/PUT: the non-strict command schemas strip the keys silently (existing behavior).

  Rejecting with 400 would break read-modify-write clients that re-send a fetched record as soon as the field appeared. Tests: create and update on all three routes with the field set succeed. Deals report it in `ignoredFields`. The next detail read derives `lastContactedAt` only from interactions: `null` for a new record without qualifying interactions, and unchanged from before the update for an existing one.
- **Reads.** The list wrapper answers 400 before calling the route handler. Messages come from `resolveTranslations()` → `translate(key, fallback)`:
  - when any `sortField` or `sort` value (every repeated value) equals `lastContactedAt` or `last_contacted_at`: `customers.errors.last_contacted_sort_unsupported`;
  - when any query key equals `lastContactedAt`, `last_contacted_at`, `lastContactedAtFrom`, `lastContactedAtTo`, `last_contacted_at_from` or `last_contacted_at_to`, or any advanced-filter field parameter (a key for which `isAdvancedFilterFieldParameter(key)` from `lib/crud/advanced-filter-integration.ts` is true, i.e. `filter[…][field]`) has the VALUE `last_contacted_at` or `lastContactedAt`: `customers.errors.last_contacted_filter_unsupported`.

  These values had no meaning before (today they reach the generic `invalid_advanced_filter` 400 or are ignored), and existing sorting, filtering and counting are unchanged.

### IC6 — Indexes (additive, generated migration + snapshot)

`CustomerInteraction` gains two `@Index({ expression })` partial indexes. The migration is generated with `yarn db:generate`, which also updates `.snapshot-open-mercato.json`; the SQL is reviewed and nothing unrelated is kept:

- `customer_interactions_entity_last_contact_idx` on `("tenant_id", "organization_id", "entity_id", "occurred_at" desc) where "deleted_at" is null and "occurred_at" is not null and "status" in ('done','completed') and "interaction_type" in ('call','email','meeting')`;
- `customer_interactions_deal_last_contact_idx` on `("tenant_id", "organization_id", "deal_id", "occurred_at" desc)` with the same predicates plus `"deal_id" is not null`.

The generated statements are then rewritten to build online, as the module's earlier `customer_interactions` index migrations do: the migration is non-transactional (`isTransactional()` returns `false`), and `up` runs `drop index concurrently if exists` before each `create index concurrently`, so a retried deployment replaces an INVALID stub left by an interrupted build. `down` drops both with `drop index concurrently if exists`. The entity `@Index` expressions and the snapshot keep the plain definitions.

Migration evidence:
- `up` is applied by the integration suite's fresh ephemeral database;
- `down` (drop both indexes) is executed and re-`up`ed against that same disposable database, never the developer database;
- a second `yarn db:generate` pass reports no further customers schema change.

### IC7 — Failure behavior and logging

- A recency failure never yields `null` or an older value. Failures include:
  - the aggregate;
  - `userHasAllFeatures`;
  - the record-access guard;
  - a field-hook error other than a denial;
  - channel metadata drift.
- Each composing site (list wrapper, export `afterList`, detail composer) catches it once and:
  - logs through `createLogger('customers')` with only `{ component: 'interactionRecency', target, parentCount, errorClass, sqlState }`, where `sqlState` is the SQLSTATE `readPgSqlState` finds on the error or its driver cause (five digits or capitals, at least one digit), omitted otherwise. No ids, email metadata or error message;
  - reports through `reportTelemetryError(new InteractionRecencyError(), { module: 'customers', code: 'customers.interaction_recency_failed', attributes: { target, parentCount, errorClass, sqlState } })`. `InteractionRecencyError` (`lib/interactionRecency.ts`) has the fixed message `[internal] interaction recency failed`, no `cause`, and copies no text from the original error. This satisfies the checklist's no-PII/no-payload rule. The class and SQLSTATE attributes keep failures groupable and diagnosable;
  - on the list and detail paths, answers `NextResponse.json({ error: translate('customers.errors.last_contacted_unavailable', …) }, { status: 500 })` with the no-store headers, with no partial items and no error detail;
  - on the export path, throws `new CrudHttpError(500, { error: translate('customers.errors.last_contacted_unavailable', …) })`, which the factory's `handleError` returns as that translated 500.

### IC8 — UI

- `LastContactedFact` (new, `components/detail/LastContactedFact.tsx`, `header` | `highlight` variants mirroring `CreatedByFact`) renders in `PersonDetailHeader`, `CompanyDetailHeader`, `DealDetailHeader`, `PersonHighlights` and `CompanyHighlights`. It reads the record's `lastContactedAt`:
  - a string renders through the existing locale date helper;
  - `null` renders `—`;
  - both carry the help text "Latest completed call, email or meeting you can see";
  - an absent key renders nothing, even after a failed refresh;
  - the `unavailable` state (below) replaces a string or `null` value with a translated "Couldn't refresh" text and a retry control that re-runs only the read.

  The server's per-record decision is the only permission gate; there is no client feature check. The fact is read-only, never part of any form state, and adds no client root or provider.
- Lists: people, companies and deals add a `last_contacted_at` column with `meta: { hidden: true }` (opt-in through the column chooser), sorting disabled and no filter-builder entry. A cell renders the date for a string, `—` for `null`, and an empty cell when the key is absent.
- **Refresh.**
  - Person and company pages (v1 and v2) reload the full record after an activity change in their activity section (IC1), and that reload carries the current value. The v1 person page passes its reload to the activity section as `onDataRefresh`, which it previously lacked.
  - Undo: the mounted activity history already refreshes after an interaction undo. While it is unmounted (another tab is open), each detail page (deal, person and company, v1 and v2) calls `useInteractionUndoRefresh` with its record reload, and passes `undefined` while the history is mounted, so one undo triggers one refresh.
    - The hook reads the operation store's transitions, not every change to its `undone` list. An interaction entry joining `undone` is an undo. One leaving it is a redo only when the operation recorded next replays the same command id (the redo route records the replayed command), or, with no new operation, while the entry is still inside the store's retention window (`operationStackConstants.STACK_RETENTION_MS`). A later operation that only clears the redo history, and an entry ageing out, change nothing on the server and trigger no read, so a new activity write after an undo is refreshed once, by its own path.
    - The AppShell Undo banner still reloads the document after `markUndoSuccess` (existing behavior, unchanged here). The store listener covers the in-page undo and redo surfaces (version history, audit-log actions) and keeps the header current until that reload.
    - Person and company reloads keep their existing lock semantics: like the mounted activity section's reload, the undo-triggered reload takes the record's current `updatedAt`, because an interaction change can itself bump the parent (`recomputeNextInteraction` touches `updated_at`). Pinning the draft's older version would turn the next save into a false conflict.
  - Retries: a write rejected and then retried from the conflict UI runs the same refresh on success, because the success refresh is handed to `useGuardedMutation` as the mutation's `onSuccess`, which the retry replays.
    - Every activity write that can change recency goes through `runGuardedActivityWrite` (`components/detail/activityRefresh.ts`): planned-activity complete and cancel (`useInteractionMutations`), the inline composer, the schedule dialog (create and edit, through its own guarded mutation), mark-done in the activity section and delete (`useActivityDelete`). The helper passes the refresh as `onSuccess` and makes it a no-op on the direct success, so the caller's own post-success refresh runs once, in its existing order; after a rejected call the replayed `onSuccess` runs it.
    - The page runners forward `onSuccess`: deal (`useDealMutationContext`), person and company v2, and person and company v1, which previously dropped the third argument.
    - A successful retry also completes the form that was submitted: the inline composer clears its draft and the schedule dialog closes, but only while the draft and its activity type (composer), or the open dialog and every value it sends, including call direction, phone number and task priority (dialog), are still the ones submitted. A draft typed, a type switched or a field edited after the failure stays on screen; the refresh runs either way.
  - The deal page's data hook `useDealData` (`deals/[id]/hooks/useDealData.ts`, which owns the page's deal state and `loadData`) gains `refreshLastContactedAt()`. The page calls it after every successful activity mutation it triggers (create, complete, cancel, edit, delete, undo): through a new optional success callback of `useDealActivities` / `usePlannedActivities`, and from the existing `onActivityCreated` / `onDataRefresh` handlers. It re-reads `GET /api/customers/deals/<id>?view=lite` (the endpoint and view the page already loads, bypassing the page's in-flight dedupe cache, whose key is the URL, the organization scope version and request scope, and the sign-in marker that login writes before it navigates; a read is never shared when the viewer cannot be identified, that is when local storage cannot be read, reported once as `customers.deal_identity_marker_unavailable`, or before the backend has recorded its user) and merges only `deal.lastContactedAt`, or its absence, into the deal state, leaving drafts, `updatedAt` and all other fields untouched. This is one extra detail read per activity mutation; no state is replaced wholesale.
  - Ordering: one monotonically increasing last-contacted token, held in `useDealData`, is taken by every full load and every targeted read. A targeted read applies only while its token is still the latest. A full load always applies the rest of its payload (full-load behavior is unchanged), and it also replaces `lastContactedAt` (including removing the key when the response omits it) only while its token is still the latest; otherwise it keeps the newer value already on screen. So a targeted read that started before a later full load is discarded, an activity-triggered read never discards a deal reload, and the value never regresses to an older read. A targeted read that finishes before the first full load lands, while there is no deal state to merge into, is kept and merged into that load's payload when it arrives. A load for a deal the page no longer shows (the route id changed while it was pending) changes nothing when it settles, success or failure, and a load or targeted read requested for that deal after the switch does not start. When a full load keeps a newer value, it takes it from deal state only if that state is for the same deal, and otherwise from the newer targeted read, so a value read for the new deal before its first load lands is not lost.
  - On failure the value becomes `unavailable` (not the previous date, not `—`), the existing flash shows a translated message, and the mutation is never replayed. Retry re-runs only the read.
- i18n: every new key ships in `en`, `pl`, `de`, `es` and `ko`.

### IC9 — Tests that ship with the change

- **Unit (jest):**
  - compiled aggregate SQL: types, statuses, `occurred_at` bounds, exact association, organization `IN`, 100-id chunking with 101 and 250 ids across three organizations, the `(parent, organization)` unnest pairs with a lateral latest-row probe, access predicate ANDed, both EXISTS arms with their correlations, no content columns, no inlined grant or channel lists;
  - pairing: a returned row whose organization differs from the parent's is ignored;
  - `applyEmailVisibilityFilter`, `applyEmailHiddenFilter` and `buildEmailVisibilityMikroFilter` unchanged (literal expected SQL/filters captured before the change); `applyRelationalEmailVisibilityFilter` emits the base arms through the shared helper, omits both EXISTS arms for API keys, and omits the channel arm when the relation is null;
  - `resolveSharedChannelRelation`: metadata present → names from metadata; absent → `null`; missing property → `[internal]` error;
  - `resolveLastContactAccess`:
    - wildcard grant, denied organization, mixed organizations, API key;
    - the subject carries `customers.interactions.view` and the route's effective organization even when the route context requires the parent feature (asserted with a provider stub that returns different predicates per `requiredFeatures`);
    - field-hook denial → no organization allowed; other field-hook errors propagate;
    - RBAC and guard rejections propagate;
    - no further work when nothing is allowed;
  - list wrapper:
    - every rejected key and repeated `sort`, including `filter[0][field]=last_contacted_at` and the v2 advanced-filter form;
    - export downloads (`format=csv`, `format=json`, `format=markdown`), non-2xx and non-JSON responses: no body read and no recency call; an unknown, unoffered or repeated `format` value answered with a plain JSON list is composed;
    - values only for allowed items, key absent otherwise, order and count preserved;
    - `content-length` removed; the handler's body object never mutated;
    - uses the context recorded by `afterList` (scoped tenant included), never `createRequestContainer()` or `getAuthFromRequest()`; missing context → field absent, warning and report, response otherwise unchanged;
  - failure on each path → translated 500 with no `items`. A sentinel id and message inside the original error appear in neither the HTTP body, the logger calls, nor the telemetry call's error or attributes;
  - export hook: no-op without `exportFormat`; values with it; mixed export with a denied first row still has the column; all-denied export has none; failure → `CrudHttpError` 500;
  - factory: `exportFormat` passed on the export path only;
  - `composeCustomerDetailResponse`: clone, record organization used when the selected organization is null, `enrichment` forwarded unchanged, key absent when denied;
  - `LastContactedFact` and list cell: string, `null`, absent, unavailable with retry;
  - deal refresh (`useDealData`): a stale targeted response is ignored; a targeted response older than a later full load is ignored; a full load's response older than a later targeted read does not regress the value; an absent key clears the value; failure → unavailable with no replay; a later successful full load clears unavailable; a viewer who cannot be identified never shares an in-flight read; a load for a deal the page has left changes nothing, and a load or read requested for it after the switch never runs; a newer value read for the new deal before its first load lands survives that load; the activities hook calls the success callback after success only.
- **Equivalence (pg, `*.pg.test.ts`, disposable database).** Over a seeded matrix, the rows visible through `applyRelationalEmailVisibilityFilter` equal those visible through `applyEmailVisibilityFilter` fed by the uncapped `listGrantsForViewerOnPerson` grants and the shared channel ids of the same organization. The matrix covers:
  - matching and mismatched person/author pairs;
  - revoked (soft-deleted) grants;
  - the owner's own mail;
  - shared, private, deleted and other-organization channels;
  - an ownerless channel;
  - API keys.
- **Route-level cache tests** (jest, real route handlers, `ENABLE_CRUD_API_CACHE=true`, stubbed cache, following `deals/__tests__/route.associationPermissions.test.ts` and the `[id]/__tests__/cache.test.ts` files):
  - deals and people lists: miss, then hit. Each read carries that read's recency result, and no value stored in the cache stub contains `last_contacted_at`;
  - CSV and JSON exports neither read nor write the list cache and compute recency once;
  - person, company and deal detail: hit and miss both return the current `lastContactedAt`, and the stored cache entry never contains it.
- **Integration (Playwright API, self-contained fixtures created and cleaned up in `finally`):**
  - qualifying matrix for people, companies and deals: call, email and meeting with `done`; legacy `completed`; `canceled`/`planned`/custom; note and task; null and future `occurredAt`; ties; soft-deleted; deal-only versus entity association;
  - list/detail/export parity, for each offered export format and each parent route;
  - permission: a role without `customers.interactions.view` gets no key; a wildcard `customers.*` role gets values; an API key without the feature, and one with it;
  - tenant and organization isolation, including:
    - an all-organizations selection with authorized-empty, denied and authorized-populated rows (JSON list and JSON export show the three states; CSV shows empty cells for the first two);
    - a non-superadmin selecting an organization other than their home one;
  - private email owner versus coworker versus API key;
  - an older visible meeting beneath a newer hidden private email;
  - a conversation share granted, then revoked between two reads;
  - a shared mailbox versus a private mailbox of the same owner (via `seedConnectedChannel`, gated by `isChannelSeedingAvailable` exactly like `TC-CRM-EMAIL-VISIBILITY-002`, with `integrationMeta.dependsOnModules: ['communication_channels']` on that spec file or its folder);
  - mutation propagation: complete, cancel, PUT occurrence time, relink entity/deal, delete;
  - undo and redo of a delete and of a completion, in a separate spec gated on `audit_logs` (`TC-CRM-7700-interaction-recency-undo.spec.ts`), so the rest of the matrix runs without that module;
  - compatibility `/api/customers/activities` writes through their bridge: a dated create counts, an undated one does not until a PUT dates it, and clearing the date removes it; a note never counts;
  - writes (IC5);
  - unsupported sort/filter 400;
  - `Cache-Control` / `Vary` headers.
- **Record access (gated, `__integration__/record-access/`, `OM_ENABLE_TEST_RECORD_ACCESS_FIXTURE=1`).** The test-only provider gains an interaction row policy for principals holding a role prefixed `RAF-INTERACTIONS-`, a prefix that does NOT match the existing `RAF-GOVERNED-%` check. Such a principal may read an interaction when its `author_user_id` is null or equals the principal. The existing deal policy, and the principals it selects, are unchanged and the existing gated suites are re-run.
  - The new spec gives a `RAF-INTERACTIONS-*` viewer (with `customers.*`) a person, a company and a deal (unassigned, so readable by everyone). Each parent has an older readable call and a newer unreadable call.
  - It asserts the older timestamp on the lists (twice, recording `x-om-cache`), the export and the detail, and `null` when every qualifying interaction is unreadable.
- **PostgreSQL (jest, `OM_PG_INTEGRATION=1`):** the visibility equivalence test also proves that a legacy-only `customer_activities` row never counts, and that a canonical row beside newer legacy rows keeps its own date.
- **Browser (Playwright UI):**
  - person v2, company v2 and deal detail show the fact;
  - completing an activity from the deal page updates it while an unrelated unsaved draft stays intact;
  - `—` when there is no contact;
  - nothing for a caller without the feature;
  - the optional list column can be enabled.

### IC10 — Release evidence

- **Gate:** the ordered `validation.commands` list in `.ai/agentic.config.json` is authoritative and is run in order with the runner chosen once. At the baseline it adds `yarn i18n:check-values --baseline` to the sequence in "Integration and Test Coverage".
- **Also run:**
  - the affected integration suites, including the gated record-access folder with the fixture flag;
  - the equivalence and benchmark pg tests;
  - the migration evidence (IC6);
  - `yarn check:client-boundaries` if the script exists.
- **Query performance:** `interaction-recency.benchmark.pg.test.ts` next to `people/__tests__/cache-sealing.benchmark.pg.test.ts`, against a disposable database. Each population has 10% private email, 600 conversation shares and 600 shared channels:
  - **A:** 100 parents × 1,000 interactions in one organization, uniform across types, statuses and dates — the single-organization page;
  - **B:** the same 100 parents spread over 3 organizations — the all-organization page;
  - **C:** 1,000 parents × 100 interactions over 3 organizations — the export, 10 aggregates.

  For each case it records `EXPLAIN (ANALYZE, BUFFERS)`, 20 warm runs with p50/p95 and the statement count, and asserts the statement count: 1, 1 and 10. Target: p95 below 150 ms for A and B.
- **Bundle:** before/after first-load JS from `yarn build:app` for every page whose client code changes, within 3 KiB gzip per route and with no new dependency chunk:
  - the people, companies and deals lists;
  - people-v2 and companies-v2 detail;
  - v1 people and companies detail;
  - deals detail.
- **Runtime memory:** the umbrella spec's steady-state dev RSS budget (at most +5% under the same route scenario), measured before/after with `yarn dev:profile` (`scripts/profile-dev-rss.mjs`) on a scenario that opens each changed list and detail page.

Results go into the PR. A step that cannot run locally is reported as not run, with the reason; it is never reported as passed.

### IC11 — Out of scope, rollback, privacy declarations

- Out of scope: sorting or filtering by recency, a stored column, events, queues, search documents, AI tools, portal or webhook exposure, dashboard widgets, an admin bypass, and counting legacy `customer_activities` rows not yet migrated to canonical interactions.
- Rollback: before the field ships in a release, the enrichment may simply be removed (the indexes stay). After it has shipped, the response field is a published contract (BACKWARD_COMPATIBILITY §7). Recovery is a forward fix that keeps the field and its semantics; removing it requires the deprecation protocol.
- `privacy.ts` / `data-exit.ts`: reviewed, nothing to change.
  - Both declarations are table- and column-based. `PrivacyModuleDeclaration.dataClasses[].tables` and the data-exit `allowFields` per table offer no slot for a value computed per request.
  - This change adds no table, column or stored value. Its only source data, `customer_interactions` (with `occurred_at`), is already declared at `customers/privacy.ts:18` and exported through `customers/data-exit.ts`.
  - Erasing or anonymizing a person removes the interactions the value is computed from, so the value disappears with them.
  - The root rule to "update both when extending modules" is satisfied by this documented review: there is no new data to declare.

### IC12 — Accepted residual risks

- Multi-chunk exports read each chunk in its own statement (IC3).
- Recency versus 500-capped canonical multi-person reads, for grants and shared channels (IC3).
- One record-access predicate per response with the request's effective organization, the same as canonical interaction reads (IC3).
- Tabular exports cannot distinguish denied from authorized-empty rows (IC4).
- Telemetry carries the error class and SQLSTATE, not the message (IC7).
- The AppShell Undo banner reloads the document after an undo, so an unsaved draft on the page follows the banner's existing behavior (IC8).
- An undo-triggered person or company reload takes the record's current lock version, as the mounted activity section's reload already does (IC8).
- Completing the same command again right after undoing it reads the record twice: once for the write and once because the store cannot tell it from a redo (IC8).

### IC13 — Revision log

- **Round 1 council:**
  - list composition moved out of `afterList` into a GET wrapper;
  - export-only `afterList`;
  - explicit detail composer using the record's own organization;
  - strict visibility inputs;
  - realm feature check;
  - `ignoredFields` write handling;
  - `sort` handling, headers, telemetry code, shared-mailbox fixture, migration evidence, rollback, privacy review, performance evidence and deal-refresh draft safety.
- **Round 2 council:**
  - relational conversation-share arm;
  - one aggregate per 100 parents with `(parent, organization)` pairing;
  - wrapper context and deals contradiction check;
  - header filtering and `X-Api-Key` in `Vary`;
  - detail `record`/`enrichment` split;
  - key absence as the per-record permission signal;
  - per-path translated 500s;
  - AI-exposure wording;
  - route-level cache tests, gated record-access suite, benchmarks, bundle evidence;
  - privacy rule cited.
- **Round 3 council:**
  - **Visibility and access:**
    - shared-mailbox visibility made relational and organization-paired. This removes the unbounded channel id list, the cross-chunk mailbox snapshot gap and the cross-organization channel match;
    - a dedicated `applyRelationalEmailVisibilityFilter`, so the shared options type and its two sibling filters stay untouched;
    - the record-access subject built explicitly for interaction reads;
    - the field-access hook validated for the aggregate;
  - **Wrapper:**
    - reuses the factory's own request context (container and scope-resolved auth) recorded by `afterList`, instead of re-resolving them;
    - decides exports from the factory's response, so every request composes exactly once (via the factory's new `exportFormat` hook field);
    - the item organization key per route specified;
    - the export serialization of the three states defined;
  - **Errors:** a sanitized telemetry error;
  - **Refresh:** limited to the deal page, the only detail page without a full reload, with one last-contacted token taken by full loads and targeted reads (a full load is never discarded; only its `lastContactedAt` yields to a newer read) and an explicit unavailable state;
  - **Smaller fixes:**
    - the advanced-filter rule fixed to inspect the `[field]` parameter's value;
    - a non-overlapping fixture role prefix with all three parent kinds covered;
    - per-case benchmark populations and the umbrella RSS budget;
    - naming and translation wording.
  - **Not adopted:** a per-organization record-access predicate. Canonical interaction reads use one predicate per request scope, and providers already express organization rules in SQL.
- **Implementation evidence:**
  - the chunk statement is a lateral latest-row probe per `(parent, organization)` pair instead of `GROUP BY` + `MAX`. The `GROUP BY` plan read every qualifying row and crossed PostgreSQL's JIT cost thresholds, so population A measured 336 ms p95, 320 ms of it JIT compilation;
  - the field-policy check also declares the `occurred_at` sort the probe uses;
  - full deal loads are never discarded by an activity-triggered read; only their `lastContactedAt` yields to a newer one.
  - the index migration builds both indexes concurrently in a non-transactional migration, dropping a leftover INVALID stub first, so writes to `customer_interactions` are not blocked during deployment;
  - list responses with no rows (the factory's empty organization-scope reply) pass through without a missing-context report.

## Final Compliance Report — 2026-10-22

Reviewed root, core/customers, shared, UI/backend, cache/events, QA/specs guides and backward-compatibility contract. Scope is one computed read capability; no cross-module relation or new write model. Tenant/org and existing privacy constraints apply before aggregation; cache hit/miss semantics are explicit; typed API outputs, indexing, standard UI and all affected path tests are covered. No new PII content column or encryption mechanism is introduced. Data/API/UI and undo semantics are consistent. Verdict: ready for design review with R1–R6 surfaced; performance/privacy evidence remains mandatory at implementation.

## Changelog

- 2026-10-22 — Initial autonomous draft; adopted viewer-authorized read-time aggregation to avoid private-email metadata leakage and stale write projections.
- 2026-12-19 — Added the implementation contract (IC1–IC13) against `main` `48868b828d` and revised it after the first specification council: GET-wrapper list composition outside the cache, export-only `afterList`, explicit detail composition, strict chunk-bounded visibility inputs, per-organization partitioning, realm feature check, `ignoredFields` write handling, and the test and evidence plan.
- 2026-12-19 — Revised after the second specification council: relational conversation-share predicate in the aggregate, one aggregate per 100 parents across organizations with exact pairing, key absence as the per-record permission signal, targeted detail refresh, corrected write behavior for people/companies, per-path translated 500s, route-level cache and gated record-access tests, multi-organization and export benchmarks (IC13).
- 2026-12-19 — Revised after the third specification council: explicit interaction-read access subject and field-policy check, relational organization-paired shared-mailbox arm in a dedicated visibility function, wrapper reuse of the factory's own request context (container and scope-resolved auth), request-based export detection with a factory `exportFormat` hook field, defined export serialization, sanitized telemetry, deal-only targeted refresh ordered against full loads (IC13).
- 2026-12-19 — Implementation evidence: the per-chunk statement became a lateral latest-row probe per `(parent, organization)` pair after the benchmark showed the `GROUP BY` form at 336 ms p95 on population A (JIT compilation); the lateral form measures 2.9 ms (A), 3.0 ms (B) and 21.5 ms for the ten statements of C. The deal refresh no longer discards full loads; only their `lastContactedAt` yields to a newer read. JSON exports key the column by its header label.
- 2026-12-20 — Author-side review: the index migration now builds concurrently (non-transactional, drop-then-create, as the module's earlier `customer_interactions` indexes do); empty list pages skip the context check; the shared-mailbox privacy case moved to its own spec gated on `communication_channels`, leaving the private-email and conversation-share case ungated. A second `yarn db:generate` pass reports no customers change.
- 2026-12-20 — Final council, round 1: the deal page's in-flight read is keyed by organization scope as well as URL; detail pages refresh after an undo while the activity history is unmounted, and after a successful conflict retry; the list wrapper decides exports from the factory's response; the OpenAPI generator publishes property `description` and `readOnly`; SQLSTATE comes from `readPgSqlState`; the undo/redo cases moved to their own `audit_logs`-gated spec, with bridge-write and legacy-row coverage added.
- 2026-12-20 — Final council, round 2: the deal page's in-flight read is also keyed by the sign-in marker; a targeted read that lands before the first full load is kept; the undo listener ignores redo-history clears and expiry; composer, schedule dialog, mark-done and delete refreshes survive a conflict retry through `runGuardedActivityWrite`, and the v1 page runners forward `onSuccess`. The banner reload and the undo reload's lock version stay as they were and are listed in IC12.
- 2026-12-20 — Final council, round 3: the deal page shares no in-flight read when the viewer cannot be identified and reports unreadable identity storage once; a load for a deal the page has left changes nothing; a successful retry clears the composer draft or closes the schedule dialog when the submitted form is still on screen; an absent key stays hidden after a failed refresh; the six GETs document the recency 500 and the lists the unsupported sort/filter 400.
- 2026-12-20 — Review of the round-3 fixes: the retry check also compares the composer's activity type and the dialog's call direction, phone number and task priority; a full load keeps a newer value only from state for the same deal; a load or read requested for a deal the page has left does not start.

## 📋 Phasing and Implementation Plan

1. **Lock semantics with fixtures.** Add a customers-local typed batch query helper and qualifying/visibility matrix tests. Add only the supporting indexes and snapshot; existing endpoints remain unchanged.
2. **Integrate authorized responses.** Extend all six list/detail routes and exports after cache retrieval, update read-only OpenAPI schemas, and verify cache hit/miss, no permission and scope behavior.
3. **Expose read-only UI.** Add detail summary values and optional list columns with i18n, help text and unsupported-sort guard. Run browser hydration, refresh and failure-state tests.
4. **Verify every source mutation.** Exercise direct interaction create/update/action/delete/relink, compatibility bridge, sharing changes and undo/redo; prove no event/queue dependency.
5. **Measure and release.** Run query benchmark and client/bundle evidence, scoped suites and configured gates with selected runner. Publish canonical/visible-only semantics and keep existing contracts intact.

## Changelog

- 2026-12-27 — The [supervised CRM workflow](./2026-12-27-crm-agent-workflows.md) uses the scoped CRM last-contact timestamp to rank deals. A completed interaction resets recency. Missing visibility must be disclosed to the reviewer.
