# Enterprise privacy request inbox for Data Exit Kit

> **Status** — Proposed for implementation after the Data Exit runner integration is available.
> **Program** — [GDPR-ready deployments, WP6/WP11](../../GDPR/2026-11-15-gdpr-ready-deployments-program.md) and [#8593](https://github.com/open-mercato/open-mercato/issues/8593).
> **Execution dependencies** — [Data Exit subject export #11885](https://github.com/open-mercato/open-mercato/pull/11885) and [Data Exit subject anonymization and erasure #11961](https://github.com/open-mercato/open-mercato/pull/11961).

Extends: .ai/specs/GDPR/2026-11-15-gdpr-ready-deployments-program.md
Extends: .ai/specs/GDPR/2026-11-16-gdpr-deployment-docs.md
Extends: .ai/specs/enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md

## TLDR

Add an Enterprise Data Exit inbox for access/export and personal-data removal requests. Customers submit **Request data removal** for themselves in the signed-in portal. Authorized staff and integrations record requests from other channels through the admin UI, scoped API, operator CLI, or intake-only MCP tool. Staff verify the subject, review the impact and explicitly confirm export, anonymization, or erasure before the existing Data Exit runner can accept the action.

## Overview

The inbox is a case record for the controller. It tracks who asked for what and when, who verified the subject and approved the action, the linked Data Exit outcome, and when the requester was notified. Portal intake is an additional channel alongside the staff-led request procedure in [#10107](https://github.com/open-mercato/open-mercato/pull/10107) and the [deployment guide spec](../../GDPR/2026-11-16-gdpr-deployment-docs.md#4-data-subject-requests). The same Data Exit runner and each module's existing privacy drivers handle execution. The operator continues to decide how to communicate securely and how to handle retained records. Rights deadlines, identity checks and exceptions follow the controller's procedure. [GDPR Articles 12, 15, 17 and 20](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng/)

## Problem Statement

The program specifies request verification and Data Exit can preview and run subject work. A request received by support or in the portal still needs a durable receipt, review queue, and trace from the original request to the operator's decision. A portal customer needs a way to ask for removal without disclosing identity evidence again or authorizing destructive work directly. A retried intake call or an administrator's double click must not start another run.

## Proposed Solution

1. **Intake.** Save a case and issue an opaque receipt. Capture server timestamp, source, requested right, exact scope, requester and recording actor types, identity assurance state, and trusted source IP when the intake transport supplies one. A submitted request does not alter the subject's account or begin Data Exit processing.
2. **Review.** An authorized operator checks identity in scope, resolves and pins the verified subject through the Data Exit resolver, and selects the permitted action. An access/export request permits export. A removal request permits anonymization or permanent erasure. If the person requests both a copy and removal, record separate cases. The controller checks response delivery before confirming removal through its review procedure. The inbox never implicitly queues an export or a removal from the other case.
3. **Double confirmation.** The first action confirms the verified subject, selected action and resulting Data Exit preview. The second explicitly submits a fresh, server-bound confirmation with the displayed action-specific phrase. Enforce both steps on the server for export, anonymization, and erasure. When Data Exit enables an additional independent approval for erasure, its existing policy also applies. Account deactivation or data removal never happens on portal submission.
4. **Outcome.** Link the accepted Data Exit run, project its status, and show attention-required outcomes for blockers and failed or incomplete work. An operator records the response to the requester through the controller's approved channel. Downloads and certificates stay in Data Exit and retain its permissions and expiry. The portal exposes only the customer's receipt and a coarse status while authenticated.

WordPress separates confirmation of a personal-data request from administrator action and delegates the record-level work to plugins. Adopt the confirmation and execution split, using authenticated portal context and the existing verified staff request flow in place of building another email-token and execution system. [WordPress personal-data eraser guide](https://developer.wordpress.org/plugins/privacy/adding-the-personal-data-eraser-to-your-plugin/)

## Delta

### Capability: data-exit-privacy-request-inbox

#### ADDED Requirement: Record a request without running it

- WHEN a customer submits **Request data removal** in their authenticated portal, or a scoped intake actor records an access/export or removal request, THEN the service records one request with a receipt, server capture time, source, and available trusted origin metadata and starts no Data Exit run.
- WHEN the same intake actor retries the same idempotency key and payload, THEN the service returns the existing receipt. A different payload under that key returns a conflict. An open portal removal request for the same customer returns its existing receipt without revealing another customer's case.

#### ADDED Requirement: Require review and final confirmation

- WHEN an operator verifies a subject and confirms the action preview but exits the final confirmation, THEN no run exists for that action.
- WHEN an operator with the relevant mode feature completes both confirmations for the same in-scope subject, request version, and fresh plan, THEN the existing runner accepts exactly one linked run and applies its approval policy.
- WHEN the scope, verified identity, permission, action, or plan changes, THEN confirmation expires and the inbox asks the operator to review again before any enqueue.

#### ADDED Requirement: Reconcile processing and response separately

- WHEN the linked runner completes, refuses, expires, or stops incomplete, THEN the inbox reflects that outcome and preserves the runner's evidence and its retry rules. A completed run becomes ready for response.
- WHEN staff record a delivered response or a reasoned rejection, THEN the case closes with actor and time. A closed case cannot enqueue a second run.

## Architecture

```text
Enterprise portal form ─┐
Staff UI, API and CLI ───┼─ Enterprise privacy request service ── request ledger
MCP intake (approval) ──┘                       │
                                   verified subject + confirmed plan
                                               │
                              scoped Data Exit subject run service (DI)
                                               │
                                existing per-module privacy drivers
```

The Enterprise `privacy` module at `packages/enterprise/src/modules/privacy/` owns the inbox, case lifecycle and policy, API, operator CLI, MCP intake, and customer portal extension. It may also host separately specified governance features such as retention and tenant purge. Enterprise `data_exit` owns the subject resolver, preview, export and erasure runners, job state, independent approval, artifacts and retries. The administration entry **Data & compliance → Privacy requests** leads to the `privacy` inbox. Data Exit retains its standalone subject workbench. Link cases and runs by scoped opaque IDs. No public module depends on either Enterprise module. No code imports a peer module's implementation.

`data_exit` registers the retained or additive, typed `dataExitSubjectService` DI seam for authenticated or system-authorized callers. Define the shared interface in the Enterprise package's public contracts so independent Enterprise packages can use it after extraction without reverse imports. The service exposes scoped resolve/estimate or erase-plan preview, admit an approved intent with an idempotency key, scoped status, and existing approval or retry capabilities. It rechecks current actor and tenant/organization access and determines the exact target and plan. `privacy` soft-resolves the service. When unavailable, authorized operators can record, list and triage requests. Subject verification through the resolver, preview, approval and execution are disabled with an explanation until Data Exit is available. The inbox displays only the approved run status and delegates all archive/certificate access to Data Exit.

Private npm distribution is the commercial delivery boundary. The Enterprise module is registered only when installed and enabled. Its APIs, CLI, tool and portal surface are absent from OSS-only or Enterprise-disabled deployments. The portal integration also requires `customer_accounts`. Without it, staff/API/CLI/MCP intake remains available. No billing check or cross-module call is added to the OSS portal or to module-owned `privacy.ts` handlers.

### Identity, permissions, and source metadata

- **Staff ACLs.** Declare `privacy.requests.view`, `privacy.requests.intake`, `privacy.requests.review`, `privacy.requests.evidence.view`, and `privacy.requests.execute` in the `privacy` module `acl.ts`. The latter four depend on view as appropriate. Seed staff superadmin access, let eligible staff admins receive scoped roles, and use the shared matcher and ACL grants throughout. Intake and review grants do not confer execution. Execution checks `privacy.requests.execute` and the selected `data_exit.subject_export`, `data_exit.subject_anonymize`, or `data_exit.subject_delete` grant again at preview and submit. Data Exit's approver and broader-scope permissions still apply. A portal admin remains a customer principal with access to their own request only.
- **Portal self-intake.** The Enterprise page under `frontend/[orgSlug]/portal/privacy-requests/` declares sibling `page.meta.ts` with `requireCustomerAuth`, `requireCustomerFeatures: ['portal.privacy_requests.submit']`, and account nav. The server repeats customer authentication, feature and active-session/origin checks on both receipt reads and submission. Derive tenant, organization and `customer_accounts:user` target from validated session and canonical portal scope. Ignore caller-supplied identity by using a strict submission schema that rejects identity and scope fields. Portal sign-in establishes the requester, while staff review any additional CRM link before execution. Use `setup.defaultCustomerRoleFeatures` for built-in portal roles and document additive rollout to existing roles and custom grants. Portal notices use existing tenant-configured contact details for guests and people who lose account access after removal.
- **Staff/API/CLI/MCP reference input.** Staff may select a scoped subject candidate or record an opaque, independently issued controller reference for a request without an existing account. Reference-only cases remain unverified until staff provide the verified identifier/reference through Data Exit's normal resolution workflow. Intake never trusts requester assertions, contact evidence, or an external claim as proof of identity. For removal, allow only the confirmed subject and verified scope. Tenant-wide impact requires Data Exit's tenant-wide entitlement plus separate scope review. Portal scope never widens implicitly.
- **IP source.** Capture transport IP from the existing trusted-proxy `getClientIp` path and validate the value as IPv4/IPv6. With no trusted metadata record `null` and the reason. A support/API caller's or remote MCP client's IP denotes the recorder's transport, not the underlying user's device. Local CLI and MCP STDIO have no transport IP. For approved remote MCP calls, retain a trusted origin envelope only if the existing approval path can protect and carry it end to end. Otherwise record unavailable. Never accept an IP value from tool arguments, a request body, or an untrusted forwarded header. IP is evidence metadata, never identity proof.
- **Intake rate and duplicate limits.** Use the platform scoped rate limiter with portal customer ID and tenant/org buckets and a trusted IP bucket where available. Rate limits and the per-customer open-request constraint return the existing receipt or localized retry response without deleting the pending request. Apply bounded pagination and indexed filters to staff lists.

### Double confirmation and handoff

1. A staff reviewer moves a case from `received` to `in_review` and pins the verified target and verification method. Use optimistic locking and store the actor and verification time. An authenticated portal submission can establish account context but does not confirm the admin's selected execution target or authorize Data Exit.
2. The operator selects an eligible action on the request detail. **Review impact** computes the existing Data Exit plan or export estimate. **Continue to confirmation** records the first explicit confirmation against the current request version, verified target, tenant/org scope, actor, mode, retained/blocking outcomes and Data Exit plan digest. Expire this review token by the runner's TTL. For export, bind a token to the scoped target and estimate using the same Enterprise preview-token primitive, and revalidate the preview before creating a run. Keep raw lookup input out of the token, logs and UI URLs.
3. **Confirm and queue** submits the token and localized action-specific phrase in a separate guarded call. Atomically claim the case action, consume the review token and persist a scoped dispatch intent in `privacy`. Send the intent through `dataExitSubjectService` using the request ID and confirmed attempt ID as the idempotency key. `data_exit` enforces that key with a uniqueness check in its own run creation transaction, persists an opaque origin reference, and enqueues through its existing durable path after commit. `privacy` reconciles the linked run using that same key after a timeout or crash. The inbox is `dispatching` until Data Exit resolves the admission. A stalled or unavailable dispatch surfaces as attention required. Freeze verification, scope and action edits at dispatch and while the linked run is live or pending approval. Use the `privacy:dispatch-request-actions` worker with durable scoped intents, row claims with leases, and a periodic scheduler sweep to recover interrupted handoffs. Resolve the saved authenticated actor’s current staff features and scope, and check the attempt expiry before first admission. The worker acts as a service for that recorded actor and cannot expand the plan or authority. On retry, first reconcile any previously admitted run for the same key before applying expiry to a new admission. Permission changes, actionable plan expiry or definitive rejection before admission close the attempt without a run, unfreeze the case and require fresh review. For a response retry by the same actor, recheck current case permissions and exact attempt identity before bypassing a spent token or stale revision. Never write directly to the Data Exit queue from the portal, tool, or inbox route.
4. Finishing an inbox action follows Data Exit run status rather than duplicating job state. An `incomplete` job remains linked and offers the runner's retry only to an authorized operator. A `refused`, cancelled before writes, or expired job with no applied effects may be superseded after a fresh review and confirmation. A successful destructive run blocks additional execution on the case. A completed export that expires before delivery can be replaced only after staff record the archive as undelivered and repeat the full confirmation for a new attempt on the same case. Preserve the previous run reference. Staff may close with an approved disposition when there is no run or the linked run is terminal with zero applied effects. Sending a response remains separate from generating a run or archive.

### Commands and evidence

Use module-owned commands for intake, verification, review confirmation, submit, and close. Verification, submit and close require scoped optimistic locking through `updatedAt`, guard evaluation and a minimized audit event. Execution submission is irreversible at the runner boundary. Omit undo/redo snapshots. Record the request ID, known actor, transition, action and time in the scoped decision history. Existing Data Exit events remain authoritative for run completion. Do not broadcast identifiers, private notes, IPs, plan tokens or artifacts. If progress projection/events are unavailable, reconcile from the linked run read. Inbox API views are uncached and responses containing evidence use `Cache-Control: no-store`.

## Data Models

| Entity | Fields and invariants |
|---|---|
| `privacy_requests` | UUID id and unrelated random receipt, tenant ID, organization ID (null only for explicit staff tenant-wide cases), `createdAt` and `updatedAt`, `receivedAt` (server time for portal. Staff can record an earlier channel-receipt time, validated and auditable), source and actor kind, requested right `access_export` or `removal`, recorded-by actor ID, encrypted candidate/verified subject and optional opaque controller reference, `verificationMethod`, verifier and time, restricted encrypted `sourceIp` and IP attribution, review/closed state, response time/bounded disposition code, and retention markers. Index tenant/org, created time and queryable status. Exclude IP from indexes and the ordinary list projection. Do not add a relationship to portal/CRM identity rows. At-rest maps cover linkable identity, evidence and IP fields. |
| `privacy_request_actions` | Request ID, attempt ID, scope, actor, action, revalidation digest, confirmation state and expiration, consumed time, linked run ID, and timestamps. Unique attempt ID and at most one live action per request. Preserve prior attempts. Prevent a further run after successful destructive work or a recorded delivered response. Allow the documented expired-export replacement. Treat submit as a compare-and-set. Store server-issued token digests. Scrub unused action state after expiry. Links to the Data Exit runner are IDs resolved by scoped DI. Reject cross-scope linking. |
| `privacy_request_events` | Scope, request ID, idempotency/transition IDs, actor, decision code and server time. Evidence event records have no source IP, raw lookups, documents, tokens, or arbitrary request text. Runtime execution evidence stays with Data Exit. |

- Use a tenant-configured case evidence window with documented defaults of 90 days from receipt for the IP and 365 days from closure for the minimized case record. Enforce the shorter limit for IP even on open cases, scrub unneeded subject links and intake evidence on closure or on request-specific erasure where allowed, and keep only the configured accountability record after closure. Ship an inbox-owned bounded daily sweep registered in Enterprise `privacy` with the scheduler. When the broader retention carrier lands, register this owner sweep with that scheduler and keep one active schedule. `privacy` owns its `privacy.ts` entries and cleanup policy for request-related data. Record approved retention exceptions through the existing controller procedure. No retention timer starts or extends solely through retries.
- The queue displays age and a controller review target derived from `receivedAt`. The target is an operational reminder rather than an automated legal decision. The controller handles extensions, rights outside this scope, communications and backup replay through the existing guide. Sensitive evidence access requires `privacy.requests.evidence.view` and is audited without values. The supported response route does not expose IP, internal decisions, certificates, or ZIPs to portal users.

## API Contracts

Add the inbox under `/api/privacy/requests` and its customer projection under `/api/privacy/portal/requests`. Data Exit run endpoints keep the `/api/data_exit` namespace. Staff endpoints use scoped staff authentication, declarative feature metadata, Zod, OpenAPI and guarded mutation execution. Portal endpoints enforce customer auth and features on the server. Derive tenant and org access from the authenticated channel. Use `buildOptimisticLockHeader(record.updatedAt)` and the existing server-side optimistic-lock validation for writes against a request. Return stable machine codes and localized copy for failures.

| Endpoint | Contract |
|---|---|
| `GET /api/privacy/requests` | `requests.view` with scope. Search by receipt and supported filters `state`, `right`, `source`, `organizationId`, and server date range. Cursor/page size ≤100. Return minimized rows, safe projections of linked run status and `updatedAt`. |
| `POST /api/privacy/requests` | `requests.intake`. Strict `{requestedRight, subjectRef?, controllerReference?, receivedAt?}` plus authorized organization selector and `Idempotency-Key`. Require one subject/evidence reference. Return `201 {id, receipt, state, createdAt, updatedAt}` or the same receipt on replay. |
| `GET /api/privacy/requests/[id]` | `requests.view` with scope. Returns case and linked run reference if authorized. `GET /[id]/evidence` separately needs `requests.evidence.view` and returns the minimum restricted evidence with audit and no-store headers. |
| `POST /api/privacy/requests/[id]/verify` | `requests.review`. Set the verified subject and evidence-method code from a valid scoped resolver result. No raw proofs or data uploads. Include optimistic lock. |
| `POST /api/privacy/requests/[id]/actions/preview` | `requests.execute` plus corresponding runner feature. `{action}` returns scoped preview, blockers and server plan reference. |
| `POST /api/privacy/requests/[id]/actions/review` | Same action features. `{planReference}` plus request version records first confirmation and returns `{reviewToken, phrase, expiresAt}`. |
| `POST /api/privacy/requests/[id]/actions/confirm` | Same action features. `{reviewToken, confirmation}` plus request version. `202 {attemptId, runId?, status}`, including `dispatching` and the existing pending approval state when the run is linked. Wrong/expired/token replay from another actor, stale revision, or changed scope cannot start work. A retry of an already accepted attempt returns the linked run. |
| `POST /api/privacy/requests/[id]/close` | `requests.review`, scoped optimistic lock and `{disposition}`. Allow `response_sent` for a completed run and approved reason codes when no run started or the linked run is terminal with zero applied effects. Allow a `delivery_expired` reason for a completed export only after its archive expires and no response was recorded, permitting a fresh reviewed attempt without closing the case. Active/incomplete destructive work cannot be hidden by closing it. |
| `POST /api/privacy/portal/requests` | Authenticated eligible customer, verified origin, strict empty JSON and idempotency key. Return `{receipt, receivedAt, status}` from the portal-safe projection, including the current status when returning an existing receipt. Derive target from session. |
| `GET /api/privacy/portal/requests/[receipt]` | Own request only within the current authenticated tenant/org and subject. Project `{receipt, receivedAt, status}` (`received`, `in_review`, `closed`). A foreign or unknown receipt returns `404`. |

Use `401` for missing authentication, `403` for missing feature, `404` for inaccessible refs, `409` for version/attempt/plan conflict, `422` for invalid input or run blockers, and `429` for scoped intake limits. Expose linked operations and artifacts via existing runner URLs and ACL, including its approval endpoint. No inbox list or action API accepts raw IP or expands identity through an arbitrary email lookup. `POST /api/privacy/requests/[id]/actions/approve` delegates to Data Exit approval, requires the existing independent approver feature and scoped runner mode, and accepts only the referenced run and fresh approval proof. The linked run endpoint remains an equivalent entry point.

### Operator CLI equivalence

Use the Enterprise `mercato privacy requests` command group. Call the authenticated inbox HTTP endpoints using the server URL and a staff session credential obtained through the existing staff sign-in flow. The source of role and scope is the same server dispatcher and service used by the staff console. Derive the actor from that credential. Reject a caller-supplied actor ID, root-shell bypass, or portal credential. The CLI uses the same scoped service policy as the HTTP API, including existing Data Exit approval checks. Read confidential inputs from a protected file or standard input and use safe summaries in stdout.

| Command | Same operation as |
|---|---|
| `mercato privacy requests create --input <file>` | Staff intake, with caller-scoped org and an idempotency key |
| `mercato privacy requests list [--state <state>]` and `show <request-id>` | Staff queue and safe case detail |
| `mercato privacy requests verify <request-id> --input <file>` | Staff verification, using scoped resolver evidence and request revision |
| `mercato privacy requests preview <request-id> --action <action>` | Preview only, no run |
| `mercato privacy requests review <request-id> --plan <reference>` | First explicit confirmation, returns a bounded review token |
| `mercato privacy requests schedule <request-id> --input <protected-file>` | Final confirmation with the token and phrase inside the protected input, then the existing Data Exit worker or pending independent approval |
| `mercato privacy requests approve <request-id> --input <file>` | Same independent Data Exit approval, with fresh proof and separate actor where required |
| `mercato privacy requests status <request-id>` and `close <request-id> --disposition <code>` | Safe run/status projection and recorded response |

CLI and API consumers receive the same stable conflict/permission semantics. Use a non-zero CLI result for validation, authorization, stale plans or runner unavailability, and return a durable attempt/receipt on success. A pending attempt is an accepted acknowledgement, not completion. Do not expose receipt evidence or files through the CLI group.

### MCP intake

Register `privacy.record_request` as a scoped mutation tool using the `ai-tools.ts` discovery convention. Its strict input matches reference/evidence-code intake and requires `requestedRight`, one scoped `subjectRef` or opaque external reference, plus an idempotency key. Any optional receipt date is validated the same way as staff intake. Results contain only the case ID, receipt and status. Use existing exposure filters, mutation approval, audit (argument names only), and scope and feature rechecks for the authenticated requester and the owner or authorized approval executor. Use the originating requester principal for intake idempotency even if a different approver executes the tool. Persist both actor IDs for the audit trail without taking either identity from tool arguments. With MCP mutations in `deny` the tool is hidden/refused. In `approval` the receipt exists only after the runtime confirms and applies the intake mutation. No MCP tool exposes preview, verification, IP lookup, export download, confirmation or execution.

## UI/UX

- **Staff inbox** (`/backend/config/privacy/requests`) is an Enterprise Data & compliance navigation entry for authorized staff. A `DataTable` shows receipt, right, source, received date, review target, status and next action, with filters, pagination, empty/error states, and a **Record request** action when granted. Scope is visible. The table excludes source IP and raw identifiers.
- **Request detail** shows receipt and history, customer/subject verification card, selected scope, linked run status, and a restricted **View intake evidence** action. Before verification present **Verify subject** and the reason for blocking processing. After verification show the action-specific impact panel with affected modules, retained categories and blockers from Data Exit. Render **Continue to confirmation** and the distinct **Confirm and queue** dialog with the phrase and cancellation. The final dialog clarifies whether another approver will be needed. Show **Open Data Exit run** for execution evidence and **Record response sent** only when the outcome supports it.
- **Customer portal** (`/{orgSlug}/portal/privacy-requests`) presents **Request data removal**, a short explanation of review and sign-in effects, a link to the tenant's privacy contact, and a deliberate **Submit removal request** action. On success keep focus on the receipt and show status without requiring re-entry of an email, collecting a reason, or presenting data deletion buttons. Provide a mobile layout and failure/retry messaging. Localize with existing i18n conventions. Dialogs support Escape and Cmd/Ctrl+Enter, and the final submit stays disabled while the phrase is missing or stale.

### Frontend architecture

Keep route metadata, authorization, scope resolution and initial reads on the server. Pass minimized view models to client islands. Use shared table, form, dialog and HTTP helpers, and paginate list rows on the server. Retrieve restricted evidence only on explicit authorized action through the audited evidence endpoint, with no-store semantics and no evidence in initial page props.

| Route | Planned server root (relative to Enterprise privacy module) | Client islands | Data owner |
|---|---|---|---|
| `/backend/config/privacy/requests` | `backend/config/privacy/requests/page.tsx` | `PrivacyRequestInboxClient` | Scoped privacy list service and list/intake APIs |
| `/backend/config/privacy/requests/[id]` | `backend/config/privacy/requests/[id]/page.tsx` | `PrivacyRequestDetailClient`, with on-demand `PrivacyRequestConfirmDialog` | Scoped privacy detail, evidence and mutation APIs with Data Exit supplying the reviewed plan and run status |
| `/{orgSlug}/portal/privacy-requests` | `frontend/[orgSlug]/portal/privacy-requests/page.tsx` | `PortalPrivacyRequestClient` | Privacy self-intake and receipt APIs scoped to the authenticated portal subject |

#### Planned client files

Place each island beside its route in `components/`. These are the planned `"use client"` files. Update the ledger before introducing another boundary.

| File | Imported by | Browser capability | Heavy dependencies | Cleanup and hydration | Server-only alternative |
|---|---|---|---|---|---|
| `PrivacyRequestInboxClient.tsx` | Staff inbox page | Interactive table filters and Record request form | None beyond shared table/form components | Initialize from server filter state, cancel superseded reads and ignore stale results | Full-page submissions would lose the shared table interaction and inline intake flow |
| `PrivacyRequestDetailClient.tsx` | Staff detail page | Verification and preview interactions, on-demand evidence disclosure and review state | None | Clear evidence and confirmation state on case changes or close, and discard stale async responses | A server-only detail cannot manage transient dialog state or explicit evidence dismissal |
| `PrivacyRequestConfirmDialog.tsx` | Staff detail island, dynamically on confirmation | Typed phrase, focus management and keyboard shortcuts | None | Reset phrase on close or plan revision and restore trigger focus on dismissal | A separate server page would replace the shared confirmation dialog interaction |
| `PortalPrivacyRequestClient.tsx` | Portal page | Submit and retry state, idempotency key reuse and receipt focus | None | Focus only after receipt renders, reuse the key on retry and ignore results after unmount | A server-only form cannot provide the specified in-place retry and receipt focus |

#### Budgets and implementation evidence

- Zero new unallowlisted `"use client"` page or layout roots. Zero client roots or islands over 300 lines without a documented justification. Zero heavy browser libraries at page or provider roots. Split growing interaction code into leaves and keep the final confirmation dialog on demand.
- No new or changed frontend provider or global bootstrap registry. Use the existing staff and portal shells and keep feature imports route-scoped.
- Attach passing `yarn check:client-boundaries` output and Playwright evidence of a route load with no hydration errors for each interactive route. Exercise inbox filter and intake with one bounded list request per filter change, detail review and keyboard-only confirmation with Escape and focus return, and mobile portal submission, receipt focus and retry.
- Capture a production-build route bundle comparison against the implementation base. Identify the route-owned client payload where comparable, and verify that the confirmation dialog loads after the confirmation action and the existing shared shells gain no feature code. A new app-wide RAM benchmark is out of scope because the design adds no global provider or client bootstrap.

### Proposed mockups

| Screen | Proposal |
|---|---|
| Staff inbox and request filters | [HTML](../assets/data-exit-privacy-request-inbox/mockup-01-inbox.html) · [PNG](../assets/data-exit-privacy-request-inbox/mockup-01-inbox.png) |
| Reviewed detail and final confirmation | [HTML](../assets/data-exit-privacy-request-inbox/mockup-02-confirmation.html) · [PNG](../assets/data-exit-privacy-request-inbox/mockup-02-confirmation.png) |
| Customer portal submission and receipt on mobile | [HTML](../assets/data-exit-privacy-request-inbox/mockup-03-portal.html) · [PNG](../assets/data-exit-privacy-request-inbox/mockup-03-portal.png) |

## Risks & Impact Review

| Scenario | Severity | Mitigation | Residual risk |
|---|---|---|---|
| Staff picks the wrong subject or tenant | Critical | Auth-bound portal subject, scoped verified target, plan-bound double confirmation, stale and cross-scope denial | Legitimately authorized operator can still attest an external identity incorrectly |
| Racing tabs, delayed approvals or enqueue uncertainty start repeat work | Critical | Request/version CAS, consume-once token, unique attempt/active run constraints, existing runner overlap and durable enqueue/recovery | Degraded runners delay processing and require reconciliation |
| IP, linked identity or customer receipts leak | High | Trusted provenance, isolated evidence ACL, encrypted storage, no-store projections, bounded retention, portal self-ownership, no raw tool/log output | Controller governs lawful use and approved retention policy |
| Portal user expects instant deletion or cannot sign in for the outcome | Medium | State that submission starts review, show receipt, provide controller contact and staff-recorded external response | Controller communication remains an operational step |
| Erasure destroys the request record before fulfillment is evidenced | High | Keep bounded minimized accountability state and separate cleanup of restricted intake evidence. The owner driver and retention sweep respect existing approved exceptions | Controller may need limited evidence retained beyond routine fulfillment |

## Resolved assumptions (autonomous defaults)

| Question | Applied default | Rationale |
|---|---|---|
| Where should the inbox live? | Enterprise `privacy` owns intake and governance. It calls Enterprise `data_exit` over the scoped DI contract. | Keeps governance separate from execution and reuses the #10107 and #11961 runner contracts |
| What does double confirmation mean? | Review confirmation, then typed action confirmation by an authorized operator, with the existing independent approval for erasure where enabled | Applies two explicit, persisted stages without creating a second approval or execution policy |
| How will evidence and timing be recorded? | Server capture time, separate optional staff receipt time, trusted transport IP with attribution, restricted evidence and configurable bounded defaults | Preserves useful intake context and separates it from identity proof and regular UI access |
| What does MCP do? | Record an intake through the existing mutating-tool approval policy | Distinguishes programmatic recording from human execution approval |

## Migration & Backward Compatibility

Staff intake preserves the published nullable `organizationId` selector: an explicitly supplied `null` intentionally selects tenant-wide intake, as does `tenantScopeWide: true`. Both require the existing tenant-wide authorization and effective tenant/organization ACL; the flag is not an additional requirement for nullable-selector clients. An omitted organization uses the concrete active selection; with All organizations selected it is refused rather than silently creating a tenant-wide request. Explicit concrete organization IDs retain scoped authorization. The ordinary UI intake action is unavailable under All organizations.

Add the Enterprise `privacy` module, tables, feature IDs, generated module/portal registrations, tool ID, CLI groups, routes and optional Data Exit origin linkage. Keep existing Data Exit run kinds, status transitions, subject ACLs, downloads, CLI, export manifest, and public privacy driver shapes intact. The linked route wraps the existing Enterprise admission path, and regular Data Exit callers continue to work. Use additive reader/projector handling for the new origin linkage and deploy the schema before enabling inbox registration. Include migration snapshots, upgrade notes and portal role grant migration/verification. Register the Enterprise module through the supported optional Enterprise module path, mirrored in the standalone template and documented when shipped. Disable `privacy` independently of Data Exit. Existing queued Data Exit runs and case evidence remain subject to their own lifecycle. Reconcile held admissions when re-enabled.

## Implementation Plan

1. **Ledger and staff intake.** Land additive migrations and encryption, scoped service and decision history, receipt uniqueness, rate limiting, staff list/detail/intake and evidence APIs, retention sweep, OpenAPI and ACL. Exercise self-contained PostgreSQL and HTTP integration fixtures, including nondeletable prior baseline behavior, cross-tenant/org, wrong ACL, received-date consistency, gateway IP attribution, retry and expiry.
2. **Runner handoff and staff UI.** Build verify, preview, review and confirm stages against the Data Exit dependency, and staff inbox/details/response views. Add CLI intake, list/show, verification, preview, review, schedule, approval, status and close parity, including credentials, actor/permission coverage and strict two-step consent. Add versioned dispatch intents without data snapshots, unique run binding, approval status projection, pre-write refusal/retry and response closure. Integration cases exercise the three action modes against the real runner, two confirmations, default and configured independent approval, disabled/missing mode grants, replay/concurrent submissions, changed target rights or scope, newly blocking data, edit rejection while dispatch is frozen, dispatch loss on both sides of run admission, role revocation before first admission, pre-write refusal closure, expired export replacement, exact replay after revision changes, and done-versus-response status. Playwright covers staff intake-to-run, phrase error and Escape cancellation, a refusal, and response closure via a completed run. Reuse Data Exit tests for the underlying data mutation audit. Attach the frontend boundary check and hydration/interaction evidence for both staff routes.
3. **Portal and MCP.** Add scoped portal nav, page, create and status endpoints, role rollout and disabled-mode tests. Playwright covers a portal-only customer's submission, receipt focus/state, duplicate retry, tenant-specific contact, and a second customer's denied lookup. Test wrong domain/origin, expired/revoked session and spoofed subject input in HTTP integration. Add MCP approval-mode intake, disabled mode, body/log redaction, scope resolution, different authorized approvers replaying the same intake actor key, audited remote IP attribution when supported, tenant isolation, and no export or erase tool exposure. Attach the portal hydration/interaction evidence defined in Frontend architecture. Refresh deployment guidance with receipt and staff response procedure, plus a customer-facing help entry.
4. **Verify and release.** Run generation and focused unit/PG, HTTP/MCP, and Playwright projects. Prove ordinary OSS portal and Data Exit operations independently and prove absence of Enterprise inbox routes/navigation/MCP in an OSS or disabled-inbox build. Confirm existing all-module privacy coverage and residue tests still pass. Attach final client-boundary output and production-build route bundle evidence. Keep test fixtures self-contained and use placeholders for mockups. Archive the Delta after the acceptance cases pass.

## Final Compliance Report — 2026-12-09

Reviewed root, Enterprise, core customer accounts, UI and AI Assistant agent guidance, the GDPR carrier specs, and the Data Exit dependencies. Implementation validation is planned above.

| Rule | Design |
|---|---|
| Tenant and organization scope | Auth-derived scope, separate explicit broader scope, checks at every read/write and enqueue |
| Public module isolation | The inbox and execution caller are Enterprise, privacy business logic remains in owning modules, and linked identity uses scoped IDs |
| Auth and mutations | Per-method staff features, portal-specific auth, existing MCP approval, guards, optimistic locking and idempotent runner admission |
| Data protection | Encrypted evidence and scope, bounded retention, existing audit and runner events with minimized projections |
| Compatibility | Additive model and entry points, existing runner and module contracts retained, staged rollout |
| UI | Existing DataTable and form/dialog components, localized and keyboard-accessible, static proposals for review |

## Changelog

### 2026-12-17

- Restore authorized explicit-null staff intake compatibility without requiring a second flag. Keep implicit All-organizations refusal and selected-organization intake. Extend route and HTTP/RBAC regressions for omitted/null/explicit concrete selectors, unauthorized tenant scope, foreign-tenant organization denial, persisted scope and ordinary UI refusal.

### 2026-12-16

- Inbox list and intake use the active organization and effective tenant. All-organizations reads remain restricted by the staff ACL and tenant; explicit filters narrow permitted scope. The ordinary staff intake action requires a concrete organization; All organizations remains a read scope, while explicit authorized tenant-wide intake remains available through the scoped API.
- Extend TC-PRIVACY-003 with all-organizations, denied explicit filters, and scope-event refresh coverage. Capture request costs for selected and all-organizations reads. Live execution and measured SQL counts remain required evidence before approval.

### 2026-12-12

- Serialize request mutations and runner reconciliation with a shared PostgreSQL request lock and monotonic versions. Verification requires a scoped match from the module that owns the subject.
- Sanitize subject labels before storage and projection, use indexed and paginated privacy scans, and route staff writes through guarded mutation hooks. Localize intake validation across the staff, portal, and MCP entry points.
- Add PostgreSQL and HTTP scenarios for staff scope, competing writes, dispatch recovery, retry and approval gates, retention, and migration rollback. Positive independent approval coverage requires the optional erasure delegate.

### 2026-12-10

- Define the frontend route boundaries, client file ledger, budgets and implementation evidence required by specification review.

### 2026-12-09

- Initial Enterprise inbox specification with staff, portal, API, CLI and MCP intake and Data Exit review and confirmation.
