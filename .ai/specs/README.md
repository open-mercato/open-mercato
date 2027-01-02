
# Specifications & Architecture Decision Records

This folder contains specifications and Architecture Decision Records (ADRs) that serve as the source of truth for design decisions and module behavior in Open Mercato.

> Note: `.ai/specs/` documents Open Source edition features. Commercial Enterprise Edition specifications are stored in `.ai/specs/enterprise/`. For Enterprise Edition licensing and partnership details, see [`packages/enterprise/README.md`](../../packages/enterprise/README.md).

## Purpose

The `.ai/specs/` folder is the central repository for:
- **Specifications**: Documented design decisions with context, alternatives considered, and rationale
- **Feature specifications**: Detailed descriptions of module functionality, API contracts, and data models
- **Implementation reference**: Living documentation that stays synchronized with the codebase
- **AI agent guidance**: Structured information that helps both humans and AI agents understand system behavior

## Naming Convention

### Specification Files
Specification files now follow one shared pattern in both OSS and enterprise folders:

- `{date}-{title}.md`

- **Date**: Creation date in ISO format (`YYYY-MM-DD`)
- **Title**: Descriptive kebab-case title (e.g., `sidebar-reorganization`, `messages-module`)
- **Legacy note**: Older specs may still use `SPEC-*` / `SPEC-ENT-*` prefixes. Keep those filenames only until they are intentionally normalized; new specs MUST use the date-first format.

**Examples**:
- `2026-01-26-sidebar-reorganization.md`
- `2026-02-17-security-module-enterprise-mfa.md`

### Meta-Documentation Files
Files like `AGENTS.md` and `CLAUDE.md` use UPPERCASE names and are not numbered—they provide guidelines for working with the specs themselves.

## Specification Directory

### Meta-Documentation

- [AGENTS.md](AGENTS.md) - Guidelines for AI agents and humans working with specs
- [CLAUDE.md](CLAUDE.md) - Claude-specific instructions (currently a placeholder)
- [LICENSE.md](LICENSE.md) - Additional licensing notes for enterprise specifications in this area

### Enterprise Specifications

- [Enterprise Specs README](enterprise/README.md) - Enterprise specification directory, scope, and licensing contact

### Pending Specifications

Specs awaiting implementation or partially complete. Focus here for actionable work.

| SPEC | Date | Title | Description |
| --- | --- | --- | --- |
| [Publish Type Declarations](2026-12-10-publish-type-declarations.md) | 2026-12-10 | Publish Type Declarations | The shared package build emits `.d.ts` files into `dist/`, every `exports`/`imports` `types` condition points at them, and the monorepo keeps resolving sources through the `@open-mercato/source` custom condition set in `tsconfig.base.json`, so standalone apps stop type-checking framework sources; import paths and runtime files are unchanged (#7701) |
| [Bookings Module](2026-08-10-bookings-module.md) | 2026-08-10 | Bookings module for Open Mercato | Proposal: reservations of people and things on a timeline, with conflict and coverage warnings, on top of `resources`, `planner` and optional `staff`, as its own package `@open-mercato/bookings`; phase 1 is the occupancy core, phases 2–4 a roadmap. Open maintainer decisions are listed in its section 21 |
| [Sales Buyer Price Preselection](2026-12-15-sales-buyer-price-preselection.md) | 2026-12-15 | Sales buyer price preselection | Read route and line dialog default that start a product line at the catalog price of the order or quote customer; a manually chosen price is kept |
| [Narrow Supported Locales](2026-11-30-narrow-supported-locales.md) | 2026-11-30 | Narrow the Supported Locale Set | Adds `restrictLocales(codes)` next to `registerLocales`: an app-level allow-list that `getSupportedLocales()` intersects with the shipped and registered locales (always keeping the default locale), so `detectLocale`, the i18n context, the tenant resolver, onboarding and translations stop serving shipped locales the app does not offer; no change without the call (#10954) |
| [Bundled Traefik hybrid TLS](2026-12-03-post-quantum-traefik-tls.md) | 2026-12-03 | Hybrid post-quantum TLS for the bundled Traefik edge | Hybrid TLS 1.3, classical fallback and certificate rollout for the optional Docker Compose overlay |
| [Channel Inbound Sources](2026-11-29-channel-inbound-sources.md) | 2026-11-29 | Channel inbound sources | Optional per-channel `inboundSources` so an IMAP or Gmail channel reads only selected folders or labels; additive adapter seams, capability flag, nullable columns, owner-gated route with its own version, default channels unchanged (#11160) |
| [Customers CrudForm Persistence](2026-11-27-customers-crudform-persistence.md) | 2026-11-27 | Customers CrudForm persistence coverage | Playwright create and update round trips for people, companies, and deals |
| [Row-Aware Search Authorization](2026-11-21-row-aware-search-authorization.md) | 2026-11-21 | Row-Aware Search Authorization | Adds additive `SearchEntityConfig.aclFeaturesMode` (`'all' \| 'any'`), wires `SearchEntityConfig.filterResults` row-level visibility checks for `messages:message`, `sales:sales_note`, and `sales:sales_document_address`, documents the search extension contracts in `BACKWARD_COMPATIBILITY.md`, and re-enables all three entities with unit and integration coverage (#5183) |
| [Data Sync Adapter Default Batch Size](2026-09-16-data-sync-adapter-default-batch-size.md) | 2026-09-16 | Data Sync Adapter Default Batch Size | Optional `DataSyncAdapter.defaultBatchSize(entityType)` so an adapter states the page size a run gets when nobody named one, resolved in `startDataSyncRun` (so the run route, Retry, the scheduled worker and provider routes all agree) and shipped on `/api/data_sync/options` to seed the dashboard's field; additive — an adapter that declares nothing keeps core's 100 |
| [Structured Catalog Module Installation](2026-11-05-structured-catalog-module-installation.md) | 2026-11-05 | Structured Catalog Module Installation | Proposal: searchable terminal module picker and additive typed recipes that preserve catalog eligibility, dependency rules, and manual installation |
| [Queued System Email Delivery](2026-10-29-queued-system-email-delivery.md) | 2026-10-29 | Queued System Email Delivery with Retry | Opt-in `OM_SYSTEM_EMAIL_DELIVERY=queued` mode: `sendEmail()` persists an encrypted `system_email_deliveries` row and enqueues its id; a `communication_channels` worker delivers it through the same provider path and retries transient failures with exponential backoff, purging content on success or final failure ([#8186](https://github.com/open-mercato/open-mercato/issues/8186)) |
| [Attachment Transfer Id Limit](2026-10-21-attachments-transfer-max-ids.md) | 2026-10-21 | Bound `attachmentIds` of `POST /api/attachments/transfer` | Caps the transfer request at 100 ids (`ATTACHMENT_TRANSFER_MAX_IDS`, the attachment list ceiling) so one request cannot load and rewrite an unbounded number of rows; longer arrays answer 400 and transfer nothing; ships under the Emergency Security Exception with the ordinary deprecation path specified as a fallback |
| [Person ↔ Company Multi-Select](2026-10-07-person-company-multi-select.md) | 2026-10-07 | Person ↔ Company Multi-Select | Replaces the single-company picker on every person company surface (classic create page, create dialog, v2 edit page, and the classic edit `PersonHighlights`) with a `TagsInput` multi-select backed by the existing `customer_person_company_links` table; edit reconciles via the per-person company-link endpoints, create gains an additive, capped `companyEntityIds[]` (`MAX_PERSON_COMPANIES`, batched assembly), and the legacy `companyEntityId` is kept as a `@deprecated` primary mirror. Primary is auto-defaulted and not user-managed. No schema change |
| [Shopify import](2026-10-06-shopify-import.md) | 2026-10-06 | Shopify import | First slice of issue #607: import Shopify products, customers, and orders through the data sync hub |
| [Dictionary Key Namespaces](2026-09-18-dictionary-key-namespaces.md) | 2026-09-18 | Dictionary Key Namespaces | Lets `dictionaryKeySchema` accept the dot-separated namespace segments modules already seed (`resources.capacity_unit`, `planner.unavailability-reasons.staff`), so `POST /api/dictionaries` stops rejecting keys the product itself emits; each segment keeps the slug rule, the create route answers a validation failure with 400 instead of 500, and a static guard fails CI on any module key the schema would reject |
| [Extensible Locale Set](2026-09-03-extensible-locale-set.md) | 2026-09-03 | Extensible Locale Set | Makes the served locale set extensible without patching `@open-mercato/*` — `Locale` derives from an augmentable `LocaleRegistry`, a `globalThis` registry owns the runtime set, and the existing tenant `translations.supported_locales` setting now drives the UI language switcher; unextended apps keep today's five locales, default and labels exactly |
| [SPEC-008](SPEC-008-2026-01-27-product-quality-widget.md) | 2026-01-27 | Product Quality Widget | Dashboard widget for tracking products with missing images/descriptions |
| [SPEC-012](implemented/SPEC-012-2026-01-27-ai-assistant-schema-discovery.md) | 2026-01-27 | AI Assistant Schema Discovery | Entity schema extraction and OpenAPI integration for MCP tools |
| [SPEC-018](implemented/SPEC-018-2026-02-05-safe-entity-flush.md) | 2026-02-05 | Atomic Phased Flush | `withAtomicFlush` — N-phase flush pipeline with optional transactions to prevent UoW data loss and partial commits |
| [SPEC-021](SPEC-021-2026-02-07-compound-commands-graph-save.md) | 2026-02-07 | Compound Commands & Graph Save | Graph-save pattern for aggregate roots and compound command wrapper for atomic multi-command operations |
| [SPEC-022](SPEC-022-2026-02-07-pos-module.md) | 2026-02-07 | POS Module | Point of Sale module for in-store retail operations |
| [SPEC-022a](SPEC-022a-2026-02-09-pos-tile-browsing.md) | 2026-02-09 | POS Tile Browsing | Tile-based product browsing UI for POS checkout |
| [SPEC-024](SPEC-024-2026-02-11-financial-module.md) | 2026-02-11 | ERP Financial Modules | ERP financial modules specification (epic-level; not yet implemented) |
| [SPEC-025](SPEC-025-2026-02-12-ai-assisted-business-rules.md) | 2026-02-12 | AI-Assisted Business Rules | AI-assisted business rule editing |
| [SPEC-029](SPEC-029-2026-02-17-ecommerce-storefront-module.md) | 2026-02-17 | Ecommerce Storefront Module | Dedicated `ecommerce` core module + `apps/storefront` starter with org-scoped stores, localized catalog APIs, faceted filters, and workflow-driven checkout |
| [SPEC-033](SPEC-033-2026-02-18-omnibus-price-tracking.md) | 2026-02-18 | Omnibus Price Tracking | EU Omnibus compliance with append-only catalog price history, lowest-price lookback resolution, and admin configuration |
| [SPEC-040](SPEC-040-2026-02-22-document-parser-module.md) | 2026-02-22 | Document Parser Module | Schema-driven AI document extraction with consensus, preview, and review workflows |
| [SPEC-046](SPEC-046-2026-02-25-customer-detail-pages-v2.md) | 2026-02-25 | Customer Detail Pages v2 | CrudForm-based rewrite of company and person detail pages with two-zone layout and UMES injection slots |
| [SPEC-046b](SPEC-046b-2026-02-27-customers-interactions-unification.md) | 2026-02-27 | Customers Interactions Unification | Canonical customer interactions model and compatibility adapters for activities/todos |
| [SPEC-046c](SPEC-046c-2026-02-28-example-module-umes-alignment-customer-tasks.md) | 2026-02-28 | Example Module UMES Alignment for Customer Tasks | Decouples example task sync and moves `/backend/customer-tasks` ownership to customers |
| [SPEC-047](SPEC-047-2026-02-25-sales-document-detail-pages-v2.md) | 2026-02-25 | Sales Document Detail Pages v2 | CrudForm-based rewrite of quote and order detail pages with two-zone layout and UMES injection slots |
| [SPEC-049](SPEC-049-2026-02-27-customers-interactions-unification.md) | 2026-02-27 | Customers Interactions Unification (Pointer) | Pointer retained for backward links; canonical spec is SPEC-046b |
| [SPEC-050](SPEC-050-2026-02-20-catalog-unit-tests.md) | 2026-02-20 | Catalog Module Test Coverage | Catalog module unit + integration test coverage expansion plan and verification matrix |
| [SPEC-050](SPEC-050-2026-02-28-sonarqube-critical-fixes.md) | 2026-02-28 | SonarQube Critical Fixes | Actionable SonarQube-flagged critical code fixes |
| [SPEC-051](SPEC-051-2026-03-02-sonarqube-code-deduplication.md) | 2026-03-02 | SonarQube Code Deduplication | Code deduplication driven by SonarQube analysis |
| [SPEC-052](SPEC-052-2026-02-22-integration-test-coverage-quick-wins.md) | 2026-02-22 | Integration Test Coverage Quick Wins | Pure-API integration tests for 6 zero-coverage core modules |
| [SPEC-053](SPEC-053-2026-03-02-b2b-prm-starter.md) | 2026-03-02 | B2B PRM Starter | B2B Partner Relationship Management starter architecture |
| [SPEC-053a](SPEC-053a-2026-03-02-b2b-prm-matching-data-phase0-api-only.md) | 2026-03-02 | B2B PRM Matching Data (Phase 0) | API-only phase for B2B PRM matching data |
| [SPEC-053b](SPEC-053b-2026-03-02-b2b-prm-operations-kpi-rfp.md) | 2026-03-02 | B2B PRM Operations, KPI & RFP | B2B partner operations, KPIs, and RFP workflows |
| [SPEC-053c](SPEC-053c-2026-03-18-b2b-prm-partner-portal-module-slimming.md) | 2026-03-18 | B2B PRM Partner Portal Module Slimming | Reducing partner portal module footprint |
| [SPEC-055](SPEC-055-2026-02-23-promotions-module.md) | 2026-02-23 | Promotions Module | Standalone promotions module with recursive rule tree, extensible evaluation engine, and resolved cart effects |
| [SPEC-056](SPEC-056-2026-02-22-whatsapp-ai-chat-integration.md) | 2026-02-22 | WhatsApp AI Chat Integration | WhatsApp conversation history, AI summaries, and tiered AI replies |
| [SPEC-058](SPEC-058-2026-03-05-sales-native-payment-gateway-refactor.md) | 2026-03-05 | Sales Native Payment Gateway Refactor | Refactor sales module payment gateway integration to native pattern |
| [SPEC-058](implemented/SPEC-058-2026-03-08-custom-route-auth-interceptor-local-pattern.md) | 2026-03-08 | Custom Route Auth Interceptor (Local Pattern) | Pattern spec for custom route authentication interceptors |
| [SPEC-059](implemented/SPEC-059-2026-03-08-middleware-injection-registry.md) | 2026-03-08 | Middleware Injection Registry | Middleware injection registry for extensible request processing |
| [SPEC-059](SPEC-059-2026-03-09-order-status-history-tab.md) | 2026-03-09 | Order Status History Tab (Superseded) | Feature merged into existing History tab |
| [SPEC-062](SPEC-062-2026-03-18-sales-native-shipping-carrier-refactor.md) | 2026-03-18 | Sales Native Shipping Carrier Refactor | Refactor sales module shipping carrier integration to native pattern |
| [SPEC-067](implemented/SPEC-067-2026-03-17-cli-standalone-app-support.md) | 2026-03-17 | CLI Standalone App Support | CLI tooling support for standalone app development |
| [SPEC-068](SPEC-068-2026-03-02-use-case-examples-framework.md) | 2026-03-02 | Use-Case Examples Framework | `create-mercato-app --example` pattern for bootstrapping use-case solutions |
| [SPEC-069](implemented/2026-02-23-core-timesheets.md) | 2026-02-23 | Core Timesheets Functionality | Core timesheets functionality in the `staff` module with My Timesheets, Projects, and phase-based approvals/policies |
| [Write Payload Guard](2026-08-26-write-payload-silent-field-drop.md) | 2026-08-26 | CRUD Write Payloads: Stop Accepting Fields and Discarding Them (partial) | Write payloads are aliased, reported or rejected, so a `200` no longer hides a discarded field. Partial: 6 bespoke customers handlers have yet to adopt the guard |
| [Checkout](2026-03-19-checkout-simple-checkout.md) | 2026-03-19 | Simple Checkout | Checkout flow specification for Phase B |
| [Checkout Wireframes](2026-03-19-checkout-simple-checkout-wireframes.md) | 2026-03-19 | Simple Checkout Wireframes | Companion wireframes for the Simple Checkout spec |
| [Registry](implemented/2026-03-20-decentralize-module-registry-generator.md) | 2026-03-20 | Decentralize Module Registry Generator | CLI refactoring for decentralized module registry generation |
| [Sync Playbook](2026-03-20-official-modules-platform-sync-playbook.md) | 2026-03-20 | Official Modules Platform Sync Playbook | Playbook for syncing official modules with platform releases |
| [Snapshots](2026-03-21-open-mercato-develop-snapshot-release.md) | 2026-03-21 | Develop Snapshot Release | Snapshot release workflow (pushes to `main`, `develop` dist-tag) |
| [Webhooks](2026-03-23-inbound-webhook-handlers.md) | 2026-03-23 | Inbound Webhook Handlers | Inbound webhook handler architecture and registration |
| [Build Check](2026-03-25-safe-build-dev-coexistence.md) | 2026-03-25 | Safe Package Verification Build | Isolated `build:check` output so verification builds never touch live `dist/` artifacts |
| [Not Found](implemented/2026-03-23-unified-record-not-found-ui-state.md) | 2026-03-23 | Unified Record Not-Found UI State | Consistent UI state for missing/deleted records |
| [Sync Excel Customers Import Foundation](2026-03-29-sync-excel-customers-import-foundation.md) | 2026-03-29 | Sync Excel Customers Import Foundation | Partially implemented `sync_excel` CSV import provider for `customers.person`, including upload/preview/import flow, integration-detail UI, and an explicit pending DB migration blocker |
| [API Key Error](implemented/2026-04-16-actionable-missing-api-key-error.md) | 2026-04-16 | Actionable Missing API Key Error | Include expected env var names in missing AI provider API key error (#1433) |
| [Push & Devices](2026-04-28-push-notifications-and-devices.md) | 2026-04-28 | Push Notifications & Devices | Generic `devices` registry + push delivered through the `communication_channels` hub (FCM/APNs/Expo adapters) + notification type registry, per-channel preferences, and a single delivery gate. Phases 1–8 implemented |
| [Harness Validation Gate](implemented/2026-05-28-harness-validation-gate.md) | 2026-05-28 | Harness Validation Gate + Module Scaffold Template Fixes | Correct stale API patterns in module-scaffold skill template; add a SKILL-level post-scaffold validation gate (yarn generate → structural cache purge → ACL sync → typecheck → /login check) in `module-scaffold/SKILL.md` §12 (#2209) |
| [Dictionary Entry Sort Mode](implemented/2026-06-02-dictionary-entry-sort-mode.md) | 2026-06-02 | Dictionary Entry Sort Mode | Configurable server-side dictionary entry ordering for generic and customer dictionaries |
| [Pluggable Email Providers](2026-06-03-pluggable-email-providers.md) | 2026-06-03 | Pluggable Email Providers | Provider-neutral outbound email delivery with Resend as the default provider and Amazon SES as the first additional provider |
| [runCrudCommandWrite](implemented/2026-06-05-run-crud-command-write-helper.md) | 2026-06-05 | runCrudCommandWrite Helper | Unified command-write helper composing fork → atomic flush → custom fields → side-effects in the only correct order (#2598) |
| [Sales Payments Tenant Scope](implemented/2026-06-06-sales-recompute-order-payment-totals-tenant-scope.md) | 2026-06-06 | sales(payments): scope `recomputeOrderPaymentTotals` order lookups by tenant/organization | Defence-in-depth scope filter + `ensureSameScope` on 7 `findOne(SalesOrder, …)` sites in `payments.ts` (#2111) |
| [Checkout Cookie sessionVersion](implemented/2026-06-06-checkout-access-cookie-non-reversible-session-version.md) | 2026-06-06 | Derive checkout access cookie sessionVersion | Non-reversible HMAC-SHA256 derivation of the embedded `sessionVersion` so the bcrypt `passwordHash` never appears in the client-readable cookie payload (#2675) |
| [Organization Sidebar Logo](2026-06-08-organization-sidebar-logo.md) | 2026-06-08 | Organization Sidebar Logo | Organization-level backend sidebar logo branding with additive `organizations.logo_url`, branding API, Directory settings UI, and admin nav brand payload |
| [Phone Calls Core Hub & Tillio Provider](2026-06-09-phone-calls-core-hub-and-tillio-provider.md) | 2026-06-09 | Phone Calls Core Hub & Tillio Provider | Provider-neutral `phone_calls` hub plus the `@open-mercato/tillio` provider; pull ingest and filterable call list implemented, later phases (transcripts, projection, InboxOps, webhooks, retention) designed |
| [Coding-Agent Session Collection](2026-06-15-coding-agent-session-collection.md) | 2026-06-15 | Coding-Agent Session Collection (Dev Session Insights) | Opt-in, consent-gated collection of sanitized Claude Code / Codex sessions: `create-mercato-app` hook installer, local PII/secret redaction (`@open-mercato/dev-session-kit`), fail-open shipper, and the OSS `coding_sessions` ingestion module (token `202` endpoint, async worker with server-side re-scan + quarantine, filesystem-first blobs + metadata index). Complements the telemetry/phone-home specs |
| [Call OpenMercato Business Rule Action](2026-06-18-call-openmercato-business-rule-action.md) | 2026-06-18 | Call OpenMercato Business Rule Action | Additive business-rule action for scoped internal API calls through selected endpoint and API key profile options |
| [Catalog Services Management](2026-06-16-catalog-services-management.md) | 2026-06-16 | Catalog Services Management | First-class sellable services in Catalog with media, categories, default pricing, structured work requirements, and additive Sales `serviceId` line integration |
| [Dictionary Custom Field Multiselect](2026-06-19-dictionary-custom-field-multiselect.md) | 2026-06-19 | Dictionary Custom Field Multiselect | Dictionary-backed custom fields can opt into multi-select CRUD form rendering while reusing existing EAV array persistence |
| [Package Previews](2026-06-22-label-based-package-previews.md) | 2026-06-22 | Label-Based Package Previews | Label-triggered pkg.pr.new previews with npm canary snapshots moved behind a separate opt-in label |
| [Push Delivery E2E Findings](2026-07-01-push-delivery-e2e-findings.md) | 2026-07-01 | Push Delivery E2E — Critical Findings (FCM) | Three org-propagation/decryption blockers found with live FCM keys and their fixes; companion to the Push & Devices spec |
| [Deal Create Initial Values](2026-07-02-deal-create-initial-values.md) | 2026-07-02 | Deal Create Form `initialValues` Prop | Additive opt-in `initialValues` prop on `CreateDealForm` so downstream apps can prefill new-deal defaults; proposes auto-default-pipeline + pluggable per-tenant page defaults |
| [Push Channels Tenant Scope](2026-07-03-push-channels-tenant-scope.md) | 2026-07-03 | Push-Provider Channels Are Tenant-Wide | `channelScope: 'tenant'` for FCM/APNs/Expo, admin-gated connect, and the cross-org credential-orphaning fix; companion to the Push & Devices spec |
| [Bulk-Import Side-Effect Suppression](2026-07-08-bulk-import-side-effect-suppression.md) | 2026-07-08 | Bulk-Import Side-Effect Suppression | Opt-in `ctx.bulkImport` flag lets a backfill defer per-record reindex/events/notifications (rebuilt in one batched pass); concurrency-safe via parameter threading, no shared engine state |
| [Documents Collaborative Editor](2026-07-08-documents-collaborative-editor.md) | 2026-07-08 | Documents — Collaborative Internal Docs Module | New `@open-mercato/documents` package (M1-M9): real-time TipTap/Yjs co-editing over a Hocuspocus sidecar with per-document sharing, comments/@mentions, version history, docx/PDF export, typed business-record links with related-documents widgets, contextual templates, and archive/favorites/duplicate/watch lifecycle |
| [Variant Form Empty Price Kinds](2026-07-10-variant-form-empty-price-kinds.md) | 2026-07-10 | Variant Form Loading with Empty Price Kinds | Distinguish price-kind request readiness from a valid empty result so catalog variant editing does not remain indefinitely loading |
| [Scoped Staff Member Directory](2026-07-15-staff-member-directory.md) | 2026-07-15 | Scoped Staff Member Directory | Narrow optional-module DI contract for resolving active, tenant- and organization-scoped staff scheduling references from trusted user IDs |
| [Warranty & RMA Claims Desk](2026-07-03-warranty-rma-claims-desk.md) | 2026-07-03 | Warranty & RMA Claims Desk | Core `warranty_claims` module: one claim aggregate with a type discriminator, line-level dispositions and grading, SLA/escalation, risk signals and adjudication, registrations and vendor policies, portal and API-key intake, and three resolution-execution bridges into `sales` (return, replacement order, credit memo) |
| [Warranty & RMA Roadmap](2026-07-16-warranty-rma-roadmap.md) | 2026-07-16 | Warranty & RMA Claims Desk — Roadmap | Competitive benchmark (19 products) plus the triaged candidate list and deferred items for the claims desk — research and triage only, no committed design |
| [Secure Workflow User-Task Access and Personal Inbox](2026-07-15-secure-workflow-user-task-access-and-personal-inbox.md) | 2026-07-15 | Secure Workflow User-Task Access and Personal Inbox | Scoped personal task visibility, assignment-safe claim/complete, separate operator and manager navigation, and direct-assignment notifications |
| [Durable Workflow User-Task Continuation](2026-07-15-durable-workflow-user-task-continuation.md) | 2026-07-15 | Durable Workflow User-Task Continuation | Atomic completion intent, replay-safe root/branch continuation, persistent retry, and explicit reconciliation with at-least-once activity semantics |
| [Contextual Workflow Task Actions](2026-07-15-contextual-workflow-task-actions.md) | 2026-07-15 | Contextual Workflow Task Actions | Provenance-checked task source context, source-owned authorization routes, stable widget seams, and a `customers.deal` reference adapter |
| [Customer Interaction Completion Event Reliability](2026-07-20-customer-interaction-completion-event-reliability.md) | 2026-07-20 | Customer Interaction Completion Event Reliability | Reliable scoped persistent publication with retry-safe per-interaction delivery state |
| [Stable Workflow Activity Outputs](2026-07-20-stable-workflow-activity-outputs.md) | 2026-07-20 | Stable Workflow Activity Outputs | Additive `activities.<activityId>` result addressing across synchronous and asynchronous workflow activities |
| [Correlated Workflow Signal Waits](2026-07-20-correlated-workflow-signal-waits.md) | 2026-07-20 | Correlated Workflow Signal Waits | Optional event correlation for exact tenant- and organization-scoped `WAIT_FOR_SIGNAL` root/branch resume |
| [Visual Editor User Task Configuration Persistence](2026-07-22-visual-editor-user-task-config-persistence.md) | 2026-07-22 | Visual Editor User Task Configuration Persistence | Lossless `USER_TASK` assignment and form configuration across node edit, workflow save, API validation, reload, and reopen |
| [Backend Route Collision Guard](2026-07-23-backend-route-collision-guard.md) | 2026-07-23 | Backend Route Collision Guard | Build-time `mercato generate` guard that fails loud when two modules emit the same backend page URL (folder-derived), mirroring the duplicate-command-id guard; route overrides unaffected |
| [`mercato upgrade` Reconcile Command](2026-07-27-mercato-upgrade-reconcile-command.md) | 2026-07-27 | `mercato upgrade` — Lock-Guarded Reconcile for Existing Deployments | Deployments run only `db:migrate` after first boot, so `entities install` / `auth sync-role-acls` never land; adds an advisory-locked `upgrade` composing the four provably-idempotent reconcile steps. Excludes `setup.seedDefaults` on audit evidence |
| [Release Upgrade Companion Automation](2026-08-01-release-upgrade-companion-automation.md) | 2026-08-01 | Release Upgrade Companion Automation | Align changelog and upgrade-note release windows and require a version-specific downstream migration skill in both monorepo and standalone agent surfaces |
| [SPEC-072](SPEC-072-2026-09-11-module-runtime-start-hook.md) | 2026-09-11 | Module Runtime Start Hook | Proposal: a `runtime.ts` convention file so a module can start a long-lived process-wide runtime once per process (`server start`, `queue worker`) with an awaited `stop()` on shutdown, instead of every host wiring it into `instrumentation.ts` by hand |
| [Global Search Linked-Result Deduplication](2026-08-06-global-search-linked-result-deduplication.md) | 2026-08-06 | Global Search Linked-Result Deduplication | Merge customer profile hits into matching navigation-less customer entity results after presenter enrichment (#5046) |
| [CrudForm Custom-Field Error Ownership](2026-08-06-crudform-custom-field-error-ownership.md) | 2026-08-06 | CrudForm Custom-Field Error Ownership | Additive opt-in prevents duplicate validation messages when a custom field renders its own error |
| [Audit-Log Read Tenant Scope Fail-Closed](2026-07-28-audit-log-read-tenant-scope-fail-closed.md) | 2026-07-28 | Audit-Log Read Tenant Scope Fail-Closed | Require a resolved tenant or explicit superadmin before listing action/access logs, closing the null-tenant unscoped read across the list, CSV export and access routes |
| [Notification Routes Fail Closed on an Unresolved Tenant Scope](2026-08-06-notifications-unresolved-tenant-scope-fail-closed.md) | 2026-08-06 | Notification Routes — Fail Closed on an Unresolved Tenant Scope | Reject notification reads and writes that cannot resolve a tenant instead of feeding `''` into a uuid column, and stop the organization switcher persisting a blank `om_selected_tenant` cookie that nulls a super-admin's tenant for the whole session |
| [Auth ACL Change Audit Logging](2026-08-07-auth-acl-change-audit-logging.md) | 2026-08-07 | Auth ACL Changes — Route Permission Writes Through the Command Bus | Role and user ACL PUTs wrote straight to the ORM and produced no action-log entry; adds log-only `auth.role-acl.update` / `auth.user-acl.update` commands, deliberately not undoable because undo is gated on `audit_logs.undo_*` rather than `auth.acl.manage` |
| [Backend Chrome Current Organization](2026-07-30-backend-chrome-current-organization.md) | 2026-07-30 | Backend Chrome Current Organization | Additive resolved `currentOrganization` on `BackendChromePayload` plus a `useCurrentOrganization()` hook, so backend UI can name the organization in scope without a second round trip and without depending on logo-gated `brand` |
| [Nav Group Order Override Domain](2026-07-30-nav-group-order-override-domain.md) | 2026-07-30 | Nav Group Order Override Domain | Wires sidebar nav group ordering as the `nav` override domain (`overrides.nav.groupOrder`) with prepend semantics beneath role and user preferences, replacing the hard-coded `defaultGroupOrder` as the only ranking source |
| [Workflow Call API Endpoint Picker](2026-07-29-workflow-call-api-endpoint-picker.md) | 2026-07-29 | Workflow Call API Endpoint Picker | Generated OpenAPI-backed discovery, bounded field hints, versioned picker state, and runtime-safe parameter serialization for `CALL_API` authoring |
| [OpenAPI Response Precedence](2026-08-11-openapi-route-declared-response-precedence.md) | 2026-08-11 | OpenAPI Route-Declared Response Precedence | Route-declared `401`/`403` responses win over the metadata-inferred defaults in the OpenAPI generator, so authored authorization responses stop being overwritten and hidden by the `x-autoGenerated` filter |
| [Capped List Count](2026-07-27-list-count-strategies.md) | 2026-07-27 | Capped List Count | Rebuild the CRUD list `COUNT` as a purpose-built query (filtering joins as `EXISTS`, projection joins dropped) so `LIMIT cap + 1` actually bounds the scan; adds one optional `totalIsCapped` response field and converts six full-result-set loops from count-terminated to short-page-terminated |
| [Scheduler Manual Trigger Audit Logging](2026-08-21-scheduler-manual-trigger-audit-logging.md) | 2026-08-21 | Scheduler Manual Trigger Audit Logging | Route manual schedule triggers through a `scheduler.jobs.trigger` command so every authenticated attempt, refusals included, writes an action-log row naming the caller, and run a manually triggered command schedule as the user who triggered it |
| [Sales Line `discount_amount` Contract](2026-08-07-sales-line-discount-amount-contract.md) | 2026-08-07 | Sales Line `discount_amount` Contract | Fixes `discount_amount` as a line-total contract with percentage-first precedence and an additive `discountAmountBasis` input flag, so recalculating a document stops re-multiplying a stored line total by quantity and a percentage-only line stops losing its discount through `lines.upsert`; pinned by an idempotency property across the order and quote paths |
| [Tenant Deal Status Vocabulary](2026-10-18-deal-status-vocabulary.md) | 2026-10-18 | Tenant Deal Status Vocabulary | Tenant/env/default outcome aliases across all consumers, with tenant-wide management authorization, optimistic locking and explicit confirmation before persisted deal classifications change |
| [General Ledger Core Engine](2026-08-18-general-ledger-core-engine.md) | 2026-08-18 | General Ledger Core Engine | Double-entry Chart of Accounts, journal entry posting, and fiscal-period locking — the accounting foundation SPEC-024 depends on; deliberately scoped with zero dependency on sales/invoicing (balance calculation deferred to a later phase) |
| [General Ledger Core Engine — Implementation Guide](2026-08-18-general-ledger-implementation-guide.md) | 2026-08-18 | General Ledger Core Engine — Implementation Guide | Short build-order companion to the full spec: entity cheat sheet, one worked posting transaction, and the pitfalls (Currency duplication, per-tenant vs per-organization `sequenceNumber`, native `SEQUENCE` gaps) a developer implementing it needs to know upfront |
| [Deal Status `lost` Spelling](2026-08-24-deal-status-lost-spelling.md) | 2026-08-24 | Deal Status Vocabulary — Rename `loose` to `lost` | Makes `lost` the canonical lost-deal status, keeps `loose` as a deprecated read alias and a `@deprecated` export, and migrates stored statuses, stage values and seeded dictionary entries without deleting a tenant's own wording |
| [Deal People Tab Parity](2026-08-27-deal-people-tab-linked-people-parity.md) | 2026-08-27 | Deal People Tab — Linked-People Parity | Extracts the company linked-people section into a shared `LinkedPeopleSection` so the deal People tab gains unlink, filters, sort, person cards and inline create; widens `GET /api/customers/deals/{id}/people` additively. Delivered as three independently revertable PRs: the deal's optimistic-lock stamp first, the UI second, and set-diffing `syncDealPeople` last so the linked date and recency sort only appear once `linkedAt` is durable |
| [Fixed Assets](2026-09-06-fixed-assets.md) | 2026-09-06 | Fixed Assets — asset register, depreciation, OT, RMK | Asset register, straight-line/one-time depreciation schedules, OT capitalization documents, disposal (LT) and impairment/reversal commands; depends on the still-unmerged `ledger` core engine (see Prerequisites) |
| [Journal Entry Line Dimension](2026-09-06-journal-entry-line-dimension.md) | 2026-09-06 | Journal Entry Line Dimension | Multi-dimensional analytical tags (cost centre in Phase 1; bank account and fixed asset in Phase 2; currency is a line column, not a dimension) on a journal entry line — a small, standalone module with no consumer of its own, built so Posting Rules Engine and (independently) Fixed Assets Phase 2 can each depend on it without depending on each other |
| [Accounts Payable](2026-09-06-accounts-payable.md) | 2026-09-06 | Accounts Payable | Vendor invoice lifecycle module — draft/pending-approval/approved/posted, workflow-engine-based approval (mirroring `sales.order-approval`), three-leg VAT-aware GL posting, hard dependency on `ledger`; payments split out 2026-09-08, see the sibling spec. **Moved here 2026-09-08 — not yet merged, PR #5962** |
| [Accounts Payable — Payments](2026-09-06-accounts-payable-payments.md) | 2026-09-06 | Accounts Payable — Payments | Payment batch module — groups posted vendor invoices into batches, live Biała Lista/MPP verification (fail-closed) before send, GL posting on send; hard dependency on both `ledger` and Accounts Payable; split out from the combined Accounts Payable spec 2026-09-08. **Moved here 2026-09-08 — not yet merged, PR #5962** |
| [Sales `external` Amounts Mode](2026-09-07-sales-external-amounts-mode.md) | 2026-09-07 | Sales `external` Amounts Mode | Opt-in `computed`/`external` mode persisted on `sales_orders.totals_mode` and `sales_order_lines.amounts_mode`, under which a caller mirroring an external book of record supplies line net/gross/tax and the document header verbatim and no recalculation path can move them, the two extension registries included; two defaulted columns, no backfill, and no behaviour change for a caller that never opts in (decisions requested; implementation in #6092) |
| [Autopay Payment Gateway](2026-09-10-autopay-hosted-pln-payment-sessions.md) | 2026-09-10 | Autopay Hosted PLN Payment Sessions | Reusable, self-service `packages/gateway-autopay` provider: hosted-redirect PLN sessions, status/cancel/refund via Autopay's confirmed APIs; ITN push notifications deferred to a follow-up spec |
| [Department Mailboxes](2026-09-20-department-mailboxes.md) | 2026-09-20 | Department Mailboxes on Provider-Owned Addresses | A department mailbox aggregate in `communication_channels` with provider-resolved membership that reads one dedicated department store and sends through each member's own channel with the department as `From`, message-level `Message-ID` identity with outbound echo suppression, and per-message actor attribution; `fan-out` over consenting member mailboxes is an optional Google fallback. Adds optional `fromAddress`/`fromName` on the adapter inputs and an act-on-behalf seam in `sendAsUser` reachable only through an explicit department intent, so every existing caller and every installation without departments is byte-identical (spec-only, #6292, depends on #4866)
| [OAuth2 Grant Lifecycle](2026-09-27-app-spec-oauth2-grant-lifecycle.md) | 2026-09-27 | App Spec: OAuth2 Grant Lifecycle for Integrations | One standard, tested way for integrations to hold and use OAuth2 grants — cross-process-safe token refresh under a Postgres advisory lock, a trustworthy reauth signal (grant status as source of truth, surfaced as a banner) and a disconnect that erases and revokes tokens, plus PKCE helpers for the code exchange; the first consumer is an official module, connect UX stays provider-owned |
| [Tax Providers Roadmap](2026-10-03-tax-providers-roadmap.md) | 2026-10-03 | Tax Providers — Roadmap & Boundaries | Umbrella for pluggable sales tax: a provider-backed tax phase in the `sales` totals pipeline, organization-level provider selection with provenance on documents, one built-in default state and one built-in table provider, a tax gateway module; twelve ADRs with rejected alternatives; child specs 1, 1b, 2, 3, 4a, 4b, 5 and 6a–6c with phased gates; status proposed |
| [Sales Tax Provider Contract](2026-10-03-sales-tax-provider-contract.md) | 2026-10-03 | Sales Tax Provider Contract | Spec 1 of the tax providers roadmap: the `TaxProvider` contract and registry, a fixed tax phase inside the provider totals calculator, Resolve and Apply steps before the write transaction, one nullable `sales_settings` column for the provider, `product-rate` as the byte-identical default state and server-written provenance in `tax_strategy_key` / `tax_info`; status proposed |
| [Attachments Owner-Scoped Reads](2026-10-06-attachments-owner-scoped-reads.md) | 2026-10-06 | Attachments — Owner-Scoped Reads for Published Files | `attachmentService.readScopedForOwner` reads a module's own published file without a principal, pinned to owner, tenant, organization and partition; the checkout pay page logo, which anonymous visitors could never load from the attachments routes, is now served by `GET /api/checkout/pay/{slug}/logo` through it |
| [GUS REGON Company Lookup](2026-10-12-gus-regon-company-lookup.md) | 2026-10-12 | GUS REGON Company Lookup | `@open-mercato/gus-regon` provider package: fill Polish company name and registered address by NIP from the GUS REGON registry (BIR1.1); opt-in card on CRM company forms, declarative registration for other CrudForms |
| [Product Configurator](2026-10-23-product-configurator-module.md) | 2026-10-23 | Product Configurator (CPQ) Module | Opt-in `product_configurator` package: versioned rule-based product models authored in a studio, a deterministic evaluator priced from catalog SKUs through a new additive `catalogPriceRowService`, configuration sessions launched from a quote, and finalisation into a quote line with an immutable snapshot that follows the line to the order; no `sales` change (spec-only, decisions requested) |
| [Microsoft 365 Email Channel via Microsoft Graph](2026-09-04-ms365-graph-email-channel.md) | 2026-09-04 | Microsoft 365 Email Channel via Microsoft Graph | New `@open-mercato/channel-ms365` provider (`ms365`) for the Communications Hub: Entra ID OAuth with PKCE, Graph Inbox delta polling, draft-from-MIME send, historical import; phase 1 polling with zero core changes, push planned for phase 2 |
| [General Ledger — Account Balances & Trial Balance (ZSiO)](2026-09-09-general-ledger-account-balances.md) | 2026-09-09 | General Ledger — Account Balances & Trial Balance (ZSiO) | Ledger owner approved the account-create retry migration and selected a single-organization, account-type pilot on top of #5663. Currency-owner agreement on the base-currency fence, verified per-scope cutover and statutory accounting sign-off remain release gates. Parent accounts and full historical authorities are Phase 2. |
| [Pluggable Password Hashing](2026-11-02-pluggable-password-hashing.md) | 2026-11-02 | Pluggable Password Hashing with Opt-in Argon2id | One `passwordHasher` service for staff and customer-portal passwords; `OM_PASSWORD_HASH=argon2id` hashes new passwords with Argon2id (OWASP defaults) and re-hashes bcrypt hashes after a successful login; the default stays bcrypt cost 10, no schema or API change |

### Implemented Specifications

Fully implemented and deployed. Canonical files live in [`implemented/`](implemented/). See [`enterprise/implemented/`](enterprise/implemented/) for enterprise specs.

| SPEC | Date | Title | Description |
| --- | --- | --- | --- |
| [SPEC-001](implemented/SPEC-001-2026-01-21-ui-reusable-components.md) | 2026-01-21 | UI Reusable Components | Library of reusable UI components and patterns |
| [SPEC-002](implemented/SPEC-002-2026-01-23-messages-module.md) | 2026-01-23 | Messages Module | Internal messaging and communication system |
| [SPEC-003](implemented/SPEC-003-2026-01-23-notifications-module.md) | 2026-01-23 | Notifications Module | User notification system with multiple channels |
| [SPEC-004](implemented/SPEC-004-2026-01-23-progress-module.md) | 2026-01-23 | Progress Module | Long-running task progress tracking |
| [SPEC-005](implemented/SPEC-005-2026-01-23-record-locking-module.md) | 2026-01-23 | Record Locking Module (Pointer) | Pointer to Enterprise [`SPEC-ENT-003`](enterprise/implemented/SPEC-ENT-003-2026-01-23-record-locking-module.md) |
| [SPEC-006](implemented/SPEC-006-2026-01-23-order-status-history.md) | 2026-01-23 | Order Status History | Sales order status tracking and history |
| [SPEC-007](implemented/SPEC-007-2026-01-26-sidebar-reorganization.md) | 2026-01-26 | Sidebar Reorganization | Backend admin panel navigation improvements |
| [SPEC-009](implemented/SPEC-009-2026-01-27-sales-dashboard-widgets.md) | 2026-01-27 | Sales Dashboard Widgets | New Orders and New Quotes dashboard widgets with date period filtering |
| [SPEC-010](implemented/SPEC-010-2026-01-27-dashboard-widget-visibility.md) | 2026-01-27 | Dashboard Widget Visibility | Feature-based access control for dashboard widgets |
| [SPEC-011](implemented/SPEC-011-2026-01-26-dashboard-analytics-widgets.md) | 2026-01-26 | Dashboard Analytics Widgets | Analytics widgets, registry, and shared chart/date-range UI |
| [SPEC-013](implemented/SPEC-013-2026-01-27-decouple-module-setup.md) | 2026-01-27 | Decouple Module Setup | `setup.ts` convention for module initialization and role features |
| [SPEC-014](implemented/SPEC-014-2026-01-28-onboarding-activation-login.md) | 2026-01-28 | Onboarding Activation Login | Duplicate-activation guard and tenant-aware login flow |
| [SPEC-015](implemented/SPEC-015-2026-01-29-module-registry-scanner-dedup.md) | 2026-01-29 | Module Registry Scanner Dedup | Deduplicate widget scanner logic in module registry generation |
| [SPEC-016](implemented/SPEC-016-2026-02-03-form-headers-footers.md) | 2026-02-03 | Form Headers & Footers | Reusable FormHeader, FormFooter, FormActionButtons design system components |
| [SPEC-017](implemented/SPEC-017-2026-02-03-version-history-panel.md) | 2026-02-03 | Version History Panel | Right-side panel showing record change history from audit logs |
| [SPEC-019](implemented/SPEC-019-2026-02-05-two-factor-authentication.md) | 2026-02-05 | Two-Factor Authentication | Legacy OSS placeholder; enterprise implementation maintained separately |
| [SPEC-020](implemented/SPEC-020-2026-02-07-related-entity-version-history.md) | 2026-02-07 | Related Entity Version History | Show child entity changes in parent entity version history panel |
| [SPEC-023](implemented/SPEC-023-2026-02-11-confirmation-dialog-migration.md) | 2026-02-11 | ConfirmDialog Refactor | Native `<dialog>` migration and `window.confirm` elimination |
| [SPEC-026](implemented/SPEC-026-2026-02-11-catalog-localization.md) | 2026-02-11 | System-Wide Entity Translations | Dedicated `entity_translations` table, global locale support, `applyLocalizedContent` helper |
| [SPEC-026a](implemented/SPEC-026a-2026-02-15-entity-translations-phase2.md) | 2026-02-15 | Entity Translations Phase 2 | TranslationManager UI, search indexer `l10n:*` fields, per-entity translatable field definitions |
| [SPEC-027](implemented/SPEC-027-2026-02-08-integration-testing-automation.md) | 2026-02-08 | Integration Testing Automation | Integration testing automation specification |
| [SPEC-028](implemented/SPEC-028-2026-02-16-multiple-sales-pipelines.md) | 2026-02-16 | Multiple Sales Pipelines | Multiple CRM pipelines with configurable stages + deal assignment |
| [SPEC-029](implemented/SPEC-029-2026-02-15-inbox-ops-agent.md) | 2026-02-15 | InboxOps Agent | Email-to-ERP action proposal system with human-in-the-loop execution flow |
| [SPEC-030](implemented/SPEC-030-2026-02-09-rate-limiting.md) | 2026-02-09 | Rate Limiting | Strategy-based rate limiting for auth endpoints |
| [SPEC-030a](implemented/SPEC-030a-2026-02-09-rate-limiting.md) | 2026-02-09 | Rate Limiting Utility | Rate limiting utility using rate-limiter-flexible |
| [SPEC-031](implemented/SPEC-031-2026-02-18-decrypt-database-cli.md) | 2026-02-18 | Decrypt Database CLI Command | CLI operation to decrypt encrypted tenant data with safety gates |
| [SPEC-032](implemented/SPEC-032-2026-02-19-notification-templates-db-only.md) | 2026-02-19 | Notification Templates (DB-Only) | DB-only architecture for versioned email/slack notification templates |
| [SPEC-034](implemented/SPEC-034-2026-02-18-units-of-measure-conversions.md) | 2026-02-18 | Units of Measure & Product Conversions | Hybrid UoM model for catalog + sales core with conversion factors and pricing tiers |
| [SPEC-034](implemented/SPEC-034-2026-02-21-dev-ephemeral-runtime.md) | 2026-02-21 | Dev Ephemeral Runtime Command | One-command worktree-friendly ephemeral dev runtime with isolated Postgres |
| [SPEC-035](implemented/SPEC-035-2026-02-22-mutation-guard-mechanism.md) | 2026-02-22 | Mutation Guard Mechanism | Generic DI-based mutation pre/post guard contract for CRUD and custom mutation routes |
| [SPEC-036](implemented/SPEC-036-2026-02-21-application-request-lifecycle-events.md) | 2026-02-21 | Application & Request Lifecycle Events | Runtime lifecycle event contract for bootstrap and API request handling |
| [SPEC-037](implemented/SPEC-037-2026-02-15-inbox-ops-agent.md) | 2026-02-15 | InboxOps Agent | Email-to-ERP action proposal system |
| [SPEC-038](implemented/SPEC-038-2026-02-23-invite-user-email.md) | 2026-02-23 | User Invite via Email | Email invitation flow for new users with secure password setup links |
| [SPEC-039](implemented/SPEC-039-2026-02-22-date-pickers.md) | 2026-02-22 | DatePicker, DateTimePicker & TimePicker | Reusable date/time picker components and CrudForm integration contracts |
| [SPEC-041](implemented/SPEC-041-2026-02-24-search-organization-scoping.md) | 2026-02-24 | Search Organization Scoping | Organization-scoped search indexing and query filtering |
| [SPEC-041](implemented/SPEC-041-2026-02-24-universal-module-extension-system.md) | 2026-02-24 | Universal Module Extension System (UMES) | DOM-inspired framework for UI extension, mutation interception, API transformation, and component replacement |
| [SPEC-041a](implemented/SPEC-041a-foundation.md) | 2026-02-24 | UMES — Foundation | InjectionPosition + headless widget infrastructure; base extension registry and rendering pipeline |
| [SPEC-041b](implemented/SPEC-041b-menu-injection.md) | 2026-02-24 | UMES — Menu Item Injection | Application chrome extensibility: sidebar, top nav, and context menus injectable from any module |
| [SPEC-041c](implemented/SPEC-041c-events-dom-bridge.md) | 2026-02-24 | UMES — Widget Events & DOM Bridge | Extended widget lifecycle events and DOM event bridge for cross-component communication |
| [SPEC-041d](implemented/SPEC-041d-response-enrichers.md) | 2026-02-24 | UMES — Response Enrichers | Data federation via server-side response enricher pipeline |
| [SPEC-041e](implemented/SPEC-041e-api-interceptors.md) | 2026-02-24 | UMES — API Interceptors | Server-side request/response interceptor pipeline for API calls |
| [SPEC-041f](implemented/SPEC-041f-datatable-extensions.md) | 2026-02-24 | UMES — DataTable Extensions | DataTable column, row-action, and bulk-action injection from external modules |
| [SPEC-041g](implemented/SPEC-041g-crudform-fields.md) | 2026-02-24 | UMES — CrudForm Field Injection | CrudForm field injection for adding, replacing, or reordering fields |
| [SPEC-041h](implemented/SPEC-041h-component-replacement.md) | 2026-02-24 | UMES — Component Replacement | Runtime component replacement: swap any registered UI element |
| [SPEC-041i](implemented/SPEC-041i-detail-page-bindings.md) | 2026-02-24 | UMES — Detail Page Bindings | Standardized slot bindings for detail pages enabling consistent cross-module extension |
| [SPEC-041j](implemented/SPEC-041j-recursive-widgets.md) | 2026-02-24 | UMES — Recursive Widgets | Recursive widget extensibility: widgets that themselves expose injection slots |
| [SPEC-041k](implemented/SPEC-041k-devtools.md) | 2026-02-24 | UMES — DevTools & Conflict Detection | Developer overlay for inspecting active extensions and detecting conflicts |
| [SPEC-041l](implemented/SPEC-041l-integration-extensions.md) | 2026-02-24 | UMES — Integration Extensions | Extension patterns specific to integration marketplace connectors |
| [SPEC-041m](implemented/SPEC-041m-mutation-lifecycle.md) | 2026-02-24 | UMES — Mutation Lifecycle Hooks | Overview of the mutation lifecycle hook system; entry point for sub-specs m1–m4 |
| [SPEC-041m1](implemented/SPEC-041m1-mutation-guard-registry.md) | 2026-02-24 | UMES — Mutation Guard Registry | DI-based registry of ordered pre/post mutation guards with short-circuit support |
| [SPEC-041m2](implemented/SPEC-041m2-sync-event-subscribers.md) | 2026-02-24 | UMES — Sync Event Subscribers | Synchronous in-request event subscribers for guaranteed ordering |
| [SPEC-041m3](implemented/SPEC-041m3-client-side-event-filtering.md) | 2026-02-24 | UMES — Client-Side Event Filtering | Client-side subscription filters for event delivery narrowing |
| [SPEC-041m4](implemented/SPEC-041m4-command-interceptors.md) | 2026-02-24 | UMES — Command Interceptors | Command-layer interceptors for wrapping or replacing command execution |
| [SPEC-041n](implemented/SPEC-041n-query-engine-extensibility.md) | 2026-02-26 | UMES — Query Engine Extensibility | Query-level enricher opt-in, unified enricher registry, sync query events |
| [SPEC-042](implemented/SPEC-042-2026-02-24-multi-id-query-parameter.md) | 2026-02-24 | Multi-ID Query Parameter | Standardized `ids` query parameter for `makeCrudRoute`-based list endpoints |
| [SPEC-043](implemented/SPEC-043-2026-02-24-reactive-notification-handlers.md) | 2026-02-24 | Reactive Notification Handlers | Reactive notification handler system for event-driven notification delivery |
| [SPEC-044](implemented/SPEC-044-2026-02-24-payment-gateway-integrations.md) | 2026-02-24 | Payment Gateway Integrations | Stripe, PayU, Przelewy24, and Apple Pay gateway adapters with webhook handling and status machine |
| [SPEC-045](implemented/SPEC-045-2026-02-24-integration-marketplace.md) | 2026-02-24 | Integration Marketplace & Connector Framework | Centralized integration framework with auto-discovered npm connectors, credentials API, and admin panel |
| [SPEC-045a](implemented/SPEC-045a-foundation.md) | 2026-02-24 | Integration Marketplace — Foundation | Registry, credentials API, operation log infrastructure, and admin panel foundation |
| [SPEC-045b](implemented/SPEC-045b-data-sync-hub.md) | 2026-02-24 | Integration Marketplace — Data Sync Hub | Import/export hub with delta streaming for bidirectional data synchronization |
| [SPEC-045c](implemented/SPEC-045c-payment-shipping-hubs.md) | 2026-02-24 | Integration Marketplace — Payment & Shipping Hubs | Payment and shipping connector hub architecture |
| [SPEC-045d](implemented/SPEC-045d-communication-notification-hubs.md) | 2026-02-24 | Integration Marketplace — Communication & Notification Hubs | Communication and notification provider hub (email, SMS, chat) |
| [SPEC-045e](implemented/SPEC-045e-webhook-hub.md) | 2026-02-24 | Integration Marketplace — Webhook Endpoints Hub | Inbound/outbound webhook receiver hub |
| [SPEC-045f](implemented/SPEC-045f-health-monitoring.md) | 2026-02-24 | Integration Marketplace — Health Monitoring | Integration health monitoring, status dashboard, and marketplace UI |
| [SPEC-045g](implemented/SPEC-045g-google-workspace.md) | 2026-02-24 | Integration Marketplace — Google Workspace | Google Workspace integration: spreadsheet-based product import |
| [SPEC-045h](implemented/SPEC-045h-stripe-payment-gateway.md) | 2026-02-24 | Integration Marketplace — Stripe Gateway | Stripe payment gateway reference implementation |
| [SPEC-045i](implemented/SPEC-045i-storage-hub.md) | 2026-03-10 | Integration Marketplace — Storage Providers Hub | File storage backend hub with pluggable drivers (local, S3, database) |
| [SPEC-048](implemented/SPEC-048-2026-02-25-notifications-sse-migration.md) | 2026-02-25 | Migrate Notifications from Polling to SSE | Replaces 5-second polling with SSE event delivery via DOM Event Bridge |
| [SPEC-049](implemented/SPEC-049-2026-02-26-message-objects-universal-view-attachments.md) | 2026-02-26 | Universal Message Object Attachments | Generic message object attachment previews/details and compose-flow wiring |
| [SPEC-050](implemented/SPEC-050-2026-02-26-dev-container-setup.md) | 2026-02-26 | Dev Container Setup | VS Code Dev Container configuration for Open Mercato |
| [SPEC-050](implemented/SPEC-050-2026-02-28-example-module-umes-alignment-customer-tasks.md) | 2026-02-28 | Example Module UMES Alignment (Pointer) | Pointer retained; canonical spec is SPEC-046c |
| [SPEC-053](implemented/SPEC-053-2026-03-03-inbox-ops-phase-2.md) | 2026-03-03 | InboxOps Agent Phase 2 | Enhanced InboxOps with additional action types and improved proposal flow |
| [SPEC-054](implemented/SPEC-054-2026-03-04-docker-windows-parity.md) | 2026-03-04 | Docker Windows Parity | Docker-based development workflow aligned for Windows parity |
| [SPEC-057](implemented/SPEC-057-2026-03-04-webhooks-module.md) | 2026-03-04 | Webhooks Module | Outbound/inbound webhooks with Standard Webhooks signing and delivery queues |
| [SPEC-057](implemented/SPEC-057-2026-03-05-standalone-app-ai-folder.md) | 2026-03-05 | Standalone App `.ai` Folder | Dedicated `.ai/` folder for `create-mercato-app` template with adapted skills and UMES reference docs |
| [SPEC-058](implemented/SPEC-058-2026-03-09-order-returns-adjustments.md) | 2026-03-09 | Order Returns & Adjustments | Order return and adjustment workflows for sales |
| [SPEC-058](implemented/SPEC-058-2026-03-10-agentic-tool-setup-standalone-app.md) | 2026-03-10 | Agentic Tool Setup — Standalone App | Agentic tool setup infrastructure for standalone apps |
| [SPEC-059](implemented/SPEC-059-2026-03-11-standalone-app-skills.md) | 2026-03-11 | Standalone App Skills | Standalone app skill definitions and configuration |
| [SPEC-060](implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md) | 2026-03-04 | Customer Identity & Portal Auth | Customer identity, portal authentication, login/signup/magic links |
| [SPEC-061](implemented/SPEC-061-2026-03-13-official-modules-lifecycle-management.md) | 2026-03-13 | Official Modules Lifecycle Management | Lifecycle management for official module packages |
| [SPEC-062](implemented/SPEC-062-2026-03-13-official-modules-development-monorepo.md) | 2026-03-13 | Official Modules Development Monorepo | Monorepo setup for official module development |
| [SPEC-063](implemented/SPEC-063-2026-03-13-official-modules-verdaccio-prototyping.md) | 2026-03-13 | Official Modules Verdaccio Prototyping | Verdaccio-based prototyping for official module publishing |
| [SPEC-064](implemented/SPEC-064-2026-03-14-official-modules-platform-versioning-policy.md) | 2026-03-14 | Official Modules Platform Versioning Policy | Versioning policy for official module platform compatibility |
| [SPEC-065](implemented/SPEC-065-2026-03-14-official-modules-cli-install-and-eject.md) | 2026-03-14 | Official Modules CLI Install & Eject | CLI commands for installing and ejecting official modules |
| [SPEC-066](implemented/SPEC-066-2026-03-15-official-modules-changesets-release-workflow.md) | 2026-03-15 | Official Modules Changesets Release Workflow | Changesets-based release workflow for official modules |
| [Checkout Pay Links](implemented/2026-03-19-checkout-pay-links.md) | 2026-03-19 | Checkout Pay Links | Pay link generation and checkout flow (Phase A) |
| [Checkout Wireframes](implemented/2026-03-19-checkout-pay-links-wireframes.md) | 2026-03-19 | Checkout Pay Links Wireframes | Companion wireframes for the Checkout Pay Links spec |
| [CRM Conversation Shared Visibility](2026-08-25-crm-channel-shared-visibility.md) | 2026-08-25 | CRM Conversation Shared Visibility | Owner-controlled sharing of personal-mailbox email: per-Person conversation grants and a whole-channel team-mailbox flag, both read-time derived so un-sharing is lossless |
| [Atlas Cloud AI Provider](implemented/2026-09-11-atlas-cloud-ai-provider.md) | 2026-09-11 | Atlas Cloud AI Provider | Optional OpenAI-compatible Atlas Cloud preset for the AI Assistant |

## Specification Structure

Each specification should include the following sections:

1. **Overview** – What the feature/decision is about and its purpose
2. **Problem Statement** – The problem being solved or the decision being made
3. **Proposed Solution** – The chosen approach with detailed design
4. **Architecture** – High-level design and component relationships
5. **Data Models** – Entity definitions, relationships, and database schema (if applicable)
6. **API Contracts** – Endpoints, request/response schemas, and examples (if applicable)
7. **UI/UX** – Frontend components and user interactions (if applicable)
8. **Configuration** – Environment variables, feature flags, and settings (if applicable)
9. **Alternatives Considered** – Other options evaluated and why they were not chosen
10. **Implementation Approach** – Step-by-step implementation plan
11. **Migration Path** – How to migrate from the old approach (if applicable)
12. **Success Metrics** – How to measure if the solution is working
13. **Open Questions** – Unresolved questions or future considerations
14. **Changelog** – Version history with dates and summaries

### Changelog Format

Every ADR must maintain a changelog at the bottom:

```markdown
## Changelog

### 2026-01-23
- Added email notification channel support
- Updated notification preferences API

### 2026-01-15
- Initial specification
```

## Workflow

### Before Coding

1. Check if a specification exists for the module you're modifying
2. Read the spec to understand design intent and constraints
3. Identify gaps or outdated sections

### When Adding Features

1. Update the corresponding specification file with:
   - New functionality description
   - API changes
   - Data model updates
2. Add a changelog entry with the date and summary

### When Creating New Modules

1. Create a new specification file at:
   - `.ai/specs/{YYYY-MM-DD}-{module-name}.md` for Open Source edition scope
   - `.ai/specs/enterprise/{YYYY-MM-DD}-{module-name}.md` for Enterprise Edition scope
2. Document the initial design before or alongside implementation
3. Include a changelog entry for the initial specification
4. Update this README.md with a link to the new specification

### After Coding

Even when not explicitly asked to update specifications:

- Generate or update the specification when implementing significant changes
- Keep specifications synchronized with actual implementation
- Document architectural decisions made during development

## For AI Agents

AI agents working on this codebase should:

1. **Always check** for existing specifications before making changes
2. **Reference specifications** to understand module behavior and constraints
3. **Update specifications** when implementing features, even if not explicitly requested
4. **Create specifications** for new modules or significant features following the naming convention
5. **Maintain changelogs** with clear, dated entries
6. **Update this README.md** when adding new specifications to the directory table

This ensures the `.ai/specs/` folder remains a reliable reference for understanding module behavior and evolution over time.

## Quick Links

- [Documentation](https://docs.openmercato.com/)
- [Architecture Guide](https://docs.openmercato.com/architecture/system-overview)
- [Contributing Guidelines](../../CONTRIBUTING.md)
- [Agent Guidelines](../../AGENTS.md)

## Related Resources

- **Root AGENTS.md**: See [/AGENTS.md](../../AGENTS.md) for comprehensive development guidelines
- **Root CONTRIBUTING.md**: See [/CONTRIBUTING.md](../../CONTRIBUTING.md) for contribution workflow
- **Documentation**: Browse the full documentation at [docs.openmercato.com](https://docs.openmercato.com/)
