# Enterprise security event alerting

Refs #10181

Extends: .ai/specs/enterprise/2026-11-13-sign-in-activity.md
Extends: .ai/specs/GDPR/2026-11-16-audit-snapshot-redaction.md

## 📝 TLDR

Tenant security administrators need an in-app alert for a spike in staff sign-in failures, a new staff device, or unusual export volume. This proposal evaluates the Enterprise sign-in log and the `data.export` action log with tenant-editable thresholds. Organization-scoped alerts also emit an event that same-organization integrations can subscribe to.

## Design decisions

The maintainer confirmed the threshold defaults and recipient permissions in Q1 and Q2 for this PR.

| # | Decision | Proposal | Rationale |
|---|---|---|---|
| Q1 | Starting thresholds | 10 account failures or 25 IP failures in 5 minutes. Over 5,000 export rows per actor per UTC day. | Keeps the account threshold in #10181. The IP rule tolerates more failures from shared networks. A daily export total detects repeated smaller exports. |
| Q2 | Who receives alerts | Add `security.alerts.receive` and `security.alerts.manage`. Existing `security.*` grants match these features. Apply effective tenant and organization permissions at delivery. | Separates receipt from policy edits and makes grants delegable. |
| Q3 | One feature or several | Ship one alert policy and delivery mechanism, with independently testable adapters for sign-ins and exports. | Administrators have one place to tune thresholds. Source availability is independent. |
| Q4 | Country detection | Limit sign-in geography to the existing sign-in log capabilities. | The scoped issue asks for new devices and the log has no country signal. GeoIP would need a separate source and privacy design. |
| Q5 | Aggregation scope | Keep each organization separate. Treat authenticated sources with no organization as a distinct tenant-wide scope. | An alert should reveal only counts from the scope the recipient can inspect. A tenant-wide aggregate across organizations would require a distinct rule and audience. |

## 📝 Overview

[The historical draft](https://github.com/open-mercato/open-mercato/blob/d3e5a87243/.ai/specs/enterprise/GDPR/2026-11-16-security-event-alerting.md) includes additional rules for portal lockouts and privileged changes, along with an alert inbox and acknowledgement. This proposal covers the three signals in #10181, in-app delivery, the integration event, and editable thresholds. Automatic account blocking and SIEM integration are out of scope.

GitLab documents stable event IDs for deduplicating repeated audit delivery and warns that external destinations can receive sensitive details. Apply the stable ID principle and publish a limited alert payload suitable for the alert's organization. [GitLab audit event streaming](https://docs.gitlab.com/administration/compliance/audit_event_streaming/)

## 📝 Problem statement and dependencies

The proposed source logs support investigation. They do not evaluate activity or notify an administrator when a rule is met.

- **Sign-in attempts.** [PR #10541](https://github.com/open-mercato/open-mercato/pull/10541) is open and supplies the Enterprise attempt log and personal new-device notice from [#8106](https://github.com/open-mercato/open-mercato/issues/8106). Implement against the merged version. Reuse its resolved tenant, organization, source attempt ID, occurrence time, IP blind index and `isNewDevice` decision. The baseline device is established by the first sign-in. A later new device can trigger the administrator alert even when the personal notification is disabled.
- **Export audit entries.** [Audit snapshot redaction §7](../GDPR/2026-11-16-audit-snapshot-redaction.md#7-export-entry-for-breach-scoping) proposes `data.export` entries with actor, entity and row count. The producer is absent from `main` at `4664687cf8`. This feature uses committed audit entries, including exports split across pages, and requires §7 to land before end-to-end implementation. Exports whose audit write fails or whose audit module is disabled lack a signal.
- **Capture limits.** The sign-in log excludes unresolved identities and rate-limited requests. The IP rule requires a trusted IP recorded by the producer. Invalid-password failures count toward the two spike rules. Changes to trusted proxy settings, authentication behavior, or rate limits belong to the owning modules.

## 📝 Proposed solution

| Rule | Evaluation and deduplication | In-app detail |
|---|---|---|
| Account failure spike | Per scoped user, count distinct failures in a rolling window ending at the source occurrence. After a match, suppress another alert for that key for one configured window. | Account ID or its authorized display label, count and window. |
| IP failure spike | Per scoped tenant blind index, use the same rolling window and cooldown. Count tenant-resolved failures across users in that scope. | Count and window. The sign-in log remains the authorized place to inspect addresses. |
| New staff device | One alert for each persisted new-device detection, deduplicated using its immutable source identity. The baseline sign-in produces no alert. | Account ID or its authorized display label and occurrence time. |
| Export volume | Sum committed `data.export` row counts for the actor in an organization or tenant-wide scope per UTC day. Raise one alert when the sum first exceeds the threshold, including when one large export crosses it. | Actor ID or its authorized display label, threshold-crossing entity and export row count, plus the daily total. |

## 📝 Delta

### Capability: security-event-alerting

#### ADDED Requirement: Scoped administrator alerts

The system SHALL notify eligible security administrators when a rule meets its configured condition and deduplicate matching signals for the rule’s window, UTC day or source new-device detection.

##### Scenario: Failures across a clock boundary

- WHEN ten distinct recorded failures for a user occur within five minutes and the sequence spans a five-minute clock boundary
- THEN one account failure alert is raised and redelivered source rows do not raise a second alert

##### Scenario: New device or unusually large export

- WHEN the sign-in log records a later new device or a committed export pushes the actor above the daily row threshold
- THEN eligible administrators receive one alert for that condition, with actor, entity and counts for the export and no exported values

#### ADDED Requirement: Tenant-owned threshold policy

The system SHALL apply threshold edits only to future evaluations in the authorized tenant.

##### Scenario: Two tenant policies

- WHEN an authorized administrator changes one tenant's threshold
- THEN the next evaluation in that tenant uses the new policy, the other tenant retains its policy, and a stale settings update receives a conflict

##### Scenario: An occurrence is processed after a threshold edit

- WHEN a source occurrence arrives before a threshold edit but is first evaluated after the edit commits
- THEN the worker uses the newly committed policy and the occurrence time for counting. Existing alerts retain their cooldown or daily deduplication.

#### ADDED Requirement: Scoped integration event

The system SHALL raise one logical event per organization-scoped alert, with a stable ID for retry deduplication.

##### Scenario: Two organizations subscribe

- WHEN organization A raises an alert and organizations A and B have webhook subscriptions
- THEN only organization A is eligible for delivery and the event carries no raw sign-in or export data

## 📝 Architecture

- The Enterprise `security` module owns settings, evaluation and delivery. A bounded worker evaluates committed occurrences. The sign-in adapter reads the module's own log. Resolve the optional audit-log reader through DI and have the owning module return only authorized, scoped `data.export` summaries. Check the merged §7 contract for a bounded, index-backed reader or wake-up seam. If it lacks one, review the additive owner-side read contract before implementation. Do not query another module's table directly. The worker's backstop must be able to recover committed rows after a dropped wake-up, including delayed inserts inside the replay horizon. Verify that each export entry’s scope represents all rows in the response. A user’s home organization alone is insufficient to scope a multi-organization export. Treat unverifiable scope as missing coverage.
- Keyset page by immutable source ID plus owner-provided time/order with a bounded overlap for late commits. Store one processing receipt per source row and rule. Count by source occurrence time and reconcile overlapping windows on late delivery. A transaction scoped to tenant, organization, rule and subject commits the receipt, deduplication decision and alert delivery intent together. Retry before commit leaves the input eligible again. The replay horizon must cover a UTC day and the documented producer retry window. Retain the receipts until that horizon and the relevant cooldown have passed. Initialize a durable start position for each source and tenant before evaluating new rows. Ignore occurrences before that start position. Use one committed settings version per evaluation, including first evaluation of late input. A settings edit never schedules a replay or clears existing deduplication. Previous occurrences can contribute to the current threshold window if they fall within it. Verify both cross-boundary and late threshold crossings with controlled clocks before enabling the rules.
- Use `createModuleEvents` to declare `security.alert.raised`. Emit from a persistent delivery worker with retry, carrying `{ id, tenantId, organizationId, rule, occurredAt }`. `id` is the stable alert ID. Category and scope are sufficient for integrations to route alerts. The event must omit actor, subject, IP, user agent, export contents, filter values and filenames. Confirm that same-organization subscribers can consume it and that null organization never reaches the wildcard webhook dispatcher. Tenant-wide alerts stay in-app because the current dispatcher treats missing organization as a tenant-wide webhook search.
- Reuse the notification service's `createBatch` with a stable alert group key and `{ skipExistingGroup: true }`. Pass `channels: ['in_app']` explicitly; omitted channels select all registered channels. Register the alert notification type in the security module's `notifications.ts` with in-app eligibility. This proposal does not add email or push delivery. Check effective ACL and organization visibility for every recipient at delivery. A scope filter based only on the user's home organization does not prove access. Tenant-wide alerts require an explicitly unrestricted organization scope. Skip users with no entitlement and record deliberate suppression separately from retryable delivery failures. Log failures with stable codes through `reportError`, without source values.

## 📝 Data model

```mermaid
flowchart LR
    classDef proposed fill:#2f6feb,color:#fff,stroke:#1b4fb0
    classDef source fill:#e5e7eb,color:#111,stroke:#9ca3af
    policy["Security alert settings"]:::proposed
    receipt["Alert processing receipt"]:::proposed
    alert["Security alert and delivery intent"]:::proposed
    signIn["Sign-in attempt"]:::source
    exportLog["Export action log entry"]:::source
    policy -->|scoped rule policy| receipt
    signIn -->|source ID and scope| receipt
    exportLog -->|source ID and scope| receipt
    receipt -->|threshold crossing| alert
```

- **Security alert settings:** at most one row per tenant. Store validated thresholds, failure window, activation and version timestamps. A default policy serves tenants without a row. Settings are tenant-wide and writable only with unrestricted organization access and the manage feature.
- **Alert processing receipt:** unique on `(tenant_id, source_kind, source_id, rule)`, with nullable organization, occurrence time and expiry. Evaluations use scoped source counts or scoped receipt projections. A projection may keep a keyed subject reference for counting, never a raw IP. Bound keyset scans and cleanup batches. Retention covers replay and suppresses older input before any new receipt is written.
- **Security alert and delivery intent:** stable ID, exact scope, rule, deduplication key, occurrence/window bounds, scoped actor reference when needed, source reference, entity kind and counts, and independent delivery status for notification and event. Keep no email, name, raw IP, user agent or record contents. Any identifying display snapshot added during implementation requires a default encryption map and scoped decryption. Keep alert rows only through the supported retry and deduplication period. The existing notification lifecycle governs recipient copies.

## 📝 API contracts and UI

- `GET /api/security/alert-settings` returns effective tenant settings and `updatedAt` when persisted. `PUT /api/security/alert-settings` validates bounded positive integer inputs and uses standard version conflict handling. The first update compares against the absent-row version and creates the row atomically. Concurrent first edits must conflict. Derive scope from the authenticated request, require the manage feature and unrestricted organization scope, export OpenAPI, and use the command and mutation guard paths. Audit only the policy change.
- A settings page under the existing Security menu uses `CrudForm`, existing layout and loading/error states, and translated labels for the two failure limits, the shared window and the daily row limit. Explain count units and UTC rollover. Expose inline validation and standard optimistic lock conflict recovery. Keep the route permission on the server and use the client component only for form interactions. Load only settings and translation strings. Use the existing notification renderer for alerts and link to source history only when the viewer has access to that destination. No bespoke history screen is needed for this scope.

### Frontend Architecture Contract

Paths below are relative to `packages/enterprise/src/modules/security/` and are proposed implementation files.

| Route / surface | Server root and data owner | Client island |
|---|---|---|
| `/backend/security/alert-settings` | `backend/security/alert-settings/page.tsx` and colocated `page.meta.ts` enforce the manage feature; the settings API owns validation, effective scope and writes. The server root resolves translations and renders the page shell. | `components/alerts/AlertSettingsForm.tsx` loads effective settings through `apiCall` and renders `CrudForm` with the returned version for conflict handling. |

| `"use client"` file | Browser capability | Imported by | Dependencies and cleanup |
|---|---|---|---|
| `components/alerts/AlertSettingsForm.tsx` | Stateful field validation, submit progress and stale-write recovery | Settings server page only | Shared form and data-call helpers; cancel or ignore stale loads on unmount. No event subscription, source-history query or browser SDK. |

Add no page-root `"use client"` directive and no global provider or bootstrap registration. Reuse the existing backend translation and form providers; keep settings state local to the island. The form must stay at or below 300 lines, with zero heavy browser-library imports at the route or provider root. The implementation PR must report the route's build/bundle size delta and justify any additional dependency or shared provider change before merge.

Before implementation approval, run `yarn check:client-boundaries` and provide a production route-load/hydration check with no console hydration errors. Playwright coverage must exercise the default and loading state, a failed load and retry, valid save and reload, inline validation, two authorized users causing a stale-write conflict, denied access, keyboard submission, a narrow viewport and a second supported locale. Use owned tenant/role fixtures and clean them up. Capture the route build/bundle result alongside this evidence; do not boot or test a proposed route in this design-only PR.

## 📋 Phasing

- Phase 1 establishes the settings and source contracts.
- Phase 2 ships evaluation and delivery. Keep the two phases in one implementation PR so settings are available when they take effect.

## 📋 Implementation Plan

### Phase 1 — Settings and ingestion contract

1. Verify both owner signals on the base branch, including actual tenant and organization projection for exports and sign-ins. Establish availability and replay limits before scheduling evaluation.
2. Add the Enterprise settings migration, snapshots, validated settings API, ACL grants and standard Security form. Exercise authorization, tenant scope, first-write conflict and stale-update conflict before exposing the setting.

### Phase 2 — Evaluation and delivery

3. Add source adapters, bounded evaluation and recovery, receipt and delivery-intent storage, and worker scheduling. Test source replay, concurrent evaluators, producer misconfiguration, occurrence time ordering, retention and threshold changes using owned fixtures.
4. Add scoped notification and event delivery, document its limits, run through the source routes and verify the settings UI, generated module registry, and open-source/Enterprise boundaries.
5. Archive the Delta to the Enterprise capability spec with the implementation.

## 🧪 Integration coverage

Use self-contained Enterprise Playwright fixtures and clean up records in teardown. Use local worker controls for ordering and retry tests.

| Flow | Assertions |
|---|---|
| `POST /api/auth/login` → Enterprise sign-in log → notifications | 9 account failures stay below threshold, the tenth fires once across a clock boundary, and delayed, concurrent and duplicate inputs do not double-alert. Test a shared trusted IP, absent IP, baseline and later new device, another tenant, and an organization-restricted administrator. |
| Server-side CSV and JSON exports → `data.export` → notifications | One large export and multiple smaller exports cross the daily threshold independently. Assert UTC rollover, actor/entity/count, absent audit module, failed audit write, and absence of exported values from notifications and events. |
| `GET` and `PUT /api/security/alert-settings`, plus Security settings page | Defaults, valid edits, input rejection, manage and organization guard, repeatable tenant isolation, concurrent first-write conflict, stale version UI and translated validation. |
| `security.alert.raised` → subscriber and webhook | Retry after publish preserves the ID. Only a same-organization webhook can receive it. A tenant-wide alert sends no webhook. Notification retries and event failures are independent. With email and push strategies configured, alert notifications still select only `in_app`; retrying with the stable group key creates no second recipient copy. |

## 📝 Risks & Impact Review

| Risk | Control and residual impact |
|---|---|
| An alert reveals activity from another organization | Exact organization partitions, effective recipient checks and no tenant-wide webhook fan-out. Verify effective wildcard entitlement and integration routing before rollout. |
| Real activity is missing upstream | Treat missing logs and rejected audit writes as missing coverage and make worker health visible to operators. Alerting cannot recover occurrences the source never committed. |
| Duplicate or missed alerts around retries or time boundaries | Persist receipts and delivery state with scope-specific uniqueness. Prove late-commit recovery and cross-boundary threshold cases at integration level. External subscribers must deduplicate by alert ID. |
| Sensitive data persists after source retention | Keep only scoped identifiers and counts, bounded replay state, and documented notification and external destination retention. |

## 📝 Migration & Backward Compatibility

The proposed module additions are additive. Existing sign-in responses, personal new-device notices and export response contracts retain their current behavior. Keep the source reads optional for tenants or deployments without the audited source enabled. The Enterprise module’s activation controls evaluation and delivery. Already delivered notifications retain their own lifecycle. Generate migrations and module discovery outputs in the implementation PR.

## Final Compliance Report

The design places evaluation in Enterprise, gates scope through the owning inputs and effective ACLs, proposes additive HTTP and event contracts, and uses the existing form and notification primitives. Implementation readiness requires both source contracts on the base branch. Verify migration output, access checks, source recovery, delivery deduplication and integration coverage on the implementation diff.

## Changelog

- 2026-12-01 — Added the settings frontend boundary, budgets and hydration evidence contract; pinned in-app notification delivery and retry deduplication options.
- 2026-11-30 — Proposed the narrowed design for #10181 and recorded maintainer confirmation of the threshold defaults and recipient permissions.
