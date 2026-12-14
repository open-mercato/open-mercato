# Opt-in inbound email admission providers

Extends: .ai/specs/2026-11-22-crm-inbound-email-admission.md ([design PR #10291](https://github.com/open-mercato/open-mercato/pull/10291))
Extends: .ai/specs/implemented/2026-05-27-email-integration-inbound-reliability-and-threading.md

## TLDR

A helpdesk can receive first-contact email from outside the CRM if an installed module opts the receiving mailbox into an admission provider. After [PR #10292](https://github.com/open-mercato/open-mercato/pull/10292) lands, the communication hub will otherwise admit ordinary inbound email through a CRM sender match or an existing thread. A provider can add a reason to admit a message while the CRM lookup continues to supply contact attribution.

## Overview

[Issue #10980](https://github.com/open-mercato/open-mercato/issues/10980) extends the admission rule for [issue #5468](https://github.com/open-mercato/open-mercato/issues/5468). The shared ingest command is the integration point for polling, Gmail push history sync, and normalized webhook jobs. Its persisted channel and the validated ingest scope establish which mailbox is receiving the message.

## Problem Statement

The baseline admission gate consumes unknown, unthreaded email without storing it. A helpdesk depends on first-contact mail that may not come from a CRM person or match a thread. Overriding the CRM contact lookup would also change the person credited on admitted mail. [Review discussion](https://github.com/open-mercato/open-mercato/pull/10292#issuecomment-7196544634)

## Prior spec drift and dependency

The checked base `main` at `cf21e82393` still uses advisory contact resolution and creates or loads a conversation before deciding how to thread an email. PR #10292 moves thread and CRM admission ahead of writes, adds `skipped`, and distinguishes a failed admission read from a deliberate skip. The baseline design is pending in #10291. Start implementation from the landed #10292 behavior and recheck this design against its final diff. A registry on current `main` has no admission gate to extend. [Current ingest command](https://github.com/open-mercato/open-mercato/blob/cf21e82393cb7ec7de2cd0e182c5bd37c0ec6fc4/packages/core/src/modules/communication_channels/commands/ingest-inbound-message.ts)

## Proposed Solution

`communication_channels` owns the admission provider registry. Modules opt in using explicit mailbox scopes. The command consults matching providers only when both baseline checks succeed but find neither a CRM contact nor a scoped thread. Any `admit` result permits normal ingest. Existing contact and threading code remains the authority for attribution and thread selection.

Zammad assigns a destination group per account and offers additional conditional filters. Dovecot applies Sieve scripts per mailbox user. These systems support keeping an explicit mailbox boundary around optional rules. Module code is sufficient for the first Open Mercato consumers, so a filter editor and rule language can wait. [Zammad account setup](https://admin-docs.zammad.org/en/latest/channels/email/accounts/account-setup.html) · [Zammad filters](https://admin-docs.zammad.org/en/latest/channels/email/filters.html) · [Dovecot Sieve](https://doc.dovecot.org/main/core/plugins/sieve.html)

## 📝 Delta

### Capability: inbound-email-admission

#### MODIFIED Requirement: Admission for ordinary inbound email

The system SHALL admit ordinary inbound email for an existing scoped thread, a scoped CRM sender match, or an `admit` result from a provider registered for the exact receiving tenant, organization, and channel.

##### Scenario: Helpdesk mailbox admits a first contact

- WHEN a sender has no scoped CRM match or thread and the receiving mailbox has an opted-in provider that returns `admit`
- THEN the normal ingest command creates the message and emits the existing received event, with no person attribution supplied by the provider

##### Scenario: The mailbox has no applicable provider

- WHEN a mailbox has no provider, the optional module is disabled, or registrations target another tenant, organization, or channel
- THEN the command applies the same scoped CRM and thread admission as #10292 and consumes a deliberate skip without a stored message, link, diagnostic, or received event

##### Scenario: Admission depends on a provider that fails

- WHEN an applicable provider fails and no other applicable provider admits the message
- THEN the command raises a retryable admission error and the worker retains its cursor or retries its job

Frozen by: `packages/core/src/modules/communication_channels/commands/__tests__/ingest-inbound-message.test.ts`

## Architecture

1. Preserve the baseline scoped channel lookup, duplicate detection, thread lookup, and CRM lookup. The baseline rules for errors still apply. In particular, a failed thread read can leave conversation identity uncertain, and a failed CRM lookup without a verified thread keeps its existing retry behavior.
2. Execute provider evaluation only for ordinary email that would otherwise be deliberately skipped. Stored channel type controls eligibility. The trusted history import origin and non-email channels use their existing paths.
3. Match registrations against the exact UUID tuple of tenant, organization, and channel established by the scoped read. A null organization matches no provider registration. The incoming email cannot choose this scope, even when its headers resemble an eligible mailbox.
4. Evaluate matching providers in stable provider ID order until one admits. Exceptions, invalid results, and timeouts are unresolved decisions. Continue evaluating other matching providers after an unresolved decision. If none admits and any decision is unresolved, raise the baseline retryable error. If every decision is `abstain` or the eligible set is empty, return the existing `skipped` status.
5. On admission, use the existing compose, link, and event paths. A provider has no mechanism to return a person ID, thread ID, or message mutation. Ordinary CRM linkers can still run through their existing paths.

Register a process-level registry in `communication_channels/di.ts`. Follow the existing channel adapter registry and process DI activation patterns. Optional modules resolve the registration service after process DI registration and can omit the glue when the hub is absent. The hub never imports a consumer module or its entities. The registry holds only boot configuration and provider DI keys. Resolve each eligible provider service from the command's job or request container at evaluation time. Provider queries use the exact tenant and organization with the existing scoped data helpers. A registration captures no entity manager, credentials, or request container at boot. [Adapter registry](https://github.com/open-mercato/open-mercato/blob/cf21e82393cb7ec7de2cd0e182c5bd37c0ec6fc4/packages/core/src/modules/communication_channels/lib/registry.ts) · [Process activation](https://github.com/open-mercato/open-mercato/blob/cf21e82393cb7ec7de2cd0e182c5bd37c0ec6fc4/packages/shared/src/lib/di/process-registrar.ts)

## Data Models

The registry holds an immutable, in-memory mapping from the exact receiving scope to enabled provider registrations. Module-owned boot configuration supplies the scopes. There is no schema change and no new retained email data. Replace the configuration and restart the app and worker processes to disable a provider on a mailbox. Already admitted messages remain subject to normal message access and retention.

## API Contracts

Add the DI service `inboundEmailAdmissionProviderRegistry` with typed module-facing exports in `communication_channels`. A registration supplies a stable, module-qualified provider ID, explicit nonempty scope tuples, and the DI key of its read-only decision service. The registering module supplies that service in job or request scope. Validate IDs, UUIDs, and registration shape with Zod at registration. Reject wildcard or duplicate registrations by provider ID, and reject duplicate scopes within one registration. Distinct providers can opt into the same scope.

The callback receives a readonly object with `tenantId`, `organizationId`, `channelId`, and `fromAddress`. A missing sender is represented as `null` using the existing ingest normalization and missing-From guard. The callback also receives a cooperative abort signal. It resolves to `admit` or `abstain`. Sender values are untrusted metadata and convey no sender authentication or authorization. Set a two-second deadline per callback using the shared timeout helper. Race completion against its abort signal so an unresponsive callback cannot delay ingest past the deadline. The callback must honor cancellation and use read-only operations. Additional policy checks belong to the owning module.

The ingest command, its output union as introduced by #10292, HTTP routes, event IDs and payloads, and adapter contracts keep their shapes. The command's existing Zod validation and authorization apply before providers run. No request option, webhook header, or provider-supplied payload field sets registry configuration.

## Edge Cases & Failure Scenarios

- A provider can deliberately admit a message without a usable From address, for example on a dedicated intake mailbox. The empty address never becomes a CRM match.
- Report provider resolution failures, exceptions, timeouts, and invalid results through the shared telemetry facade with a sanitized internal error and a stable code for the failure class. Report only the configured provider ID and scoped identifiers. Never pass the original thrown error, envelope, subject, body, raw headers, or secrets to logs, telemetry, or dead letters.
- Poll and push workers continue to advance cursors for deliberate skips and keep the starting cursor when admission is unresolved. Webhook queue retry remains the existing worker behavior. Providers may run again after a replay, so their callbacks must be safe to repeat and produce no side effects.
- A module that is absent or has no configuration registers nothing. Invalid configuration surfaces during boot and does not widen admission. All workers serving an opted-in channel need the same deployment configuration.

## Migration & Backward Compatibility

The provider service is additive. CRM lookup stays registered and works with its existing type and scope. No migration or dependency installation is required. With an empty registry, the baseline rule, effects, and cursor behavior remain intact. Disable registrations and restart workers to restore baseline admission for future messages. Document the extension point, applicable scope, timeout, and rollback in the communication hub developer documentation.

## Risks & Impact Review

| Risk | Impact | Mitigation and residual risk |
| --- | --- | --- |
| Provider receives data from the wrong mailbox | High. Its decision could widen retention across scopes. | Select by exact scope, reject wildcard configuration, and test a different tenant, organization, and channel independently. Installed module code remains trusted code. |
| Provider remains unavailable | High. Unresolved mail can delay its opted-in channel. | Preserve retries, stop each provider call at a bounded timeout, and report a sanitized error. An operator can repair or explicitly disable the provider. |
| A policy treats From as identity | High. A sender can control that field. | Document From as untrusted. Providers decide only whether to capture mail. Existing scoped access and verified thread matching continue to apply. |
| A deployment enables different scopes on different workers | Medium. Admission can vary by worker. | Document consistent deployment configuration and restart all workers when changing it. |

## Resolved assumptions (autonomous defaults)

| Question | Default | Rationale |
| --- | --- | --- |
| How does a module opt a mailbox in? | Register exact tenant, organization, and channel tuples from module-owned deployment configuration. | The owner explicitly identifies each receiving scope. This needs no channel schema or settings UI. |
| Which email details are exposed? | Start with the normalized sender and authoritative mailbox scope. | First-contact admission works without exposing message content, recipient lists, or raw provider payloads. |
| Should the skip count ship now? | Defer a per-channel count. | A reliable consumed-skip count needs a cursor-aware definition under retries and separate retention and access decisions. The registry adds no per-message diagnostics. |

## Implementation Plan

### Phase 1 — Scoped extension and ingest behavior

1. After #10292 lands, characterize the shared command with an empty registry. Pin scoped CRM and thread admission, trusted history bypass, mail excluded by scope, and attribution on a verified reply. Run and commit the characterization before changing ingest.
2. Add the registry and wire it at the deliberate-skip decision. Unit-test registration validation, duplicate handling, module absence, exact matching across each scope component, first-contact admission, CRM attribution, provider abstention, exceptions, timeouts, invalid results, and the behavior when another provider admits. Verify that a retry and a deliberate skip both happen before persistence or events.
3. Document boot registration, the callback contract, failure diagnostics, and rollback. Validate module discovery and decoupling with `yarn generate` and the existing module-decoupling checks.

### Phase 2 — Entry points and compatibility

1. Extend the existing integration fixture for ingest through `POST /api/communication_channels/test-seed` using an optional test-only provider registered for the exact channel created by the env-gated fixture. Use independently created channels and CRM records. Assert admit on the opted-in mailbox and skip on the other mailbox. Cover a matching CRM sender and a scoped thread with existing tests. Use the existing test-only harness to register the provider after creating the fixtures. Remove the registration and the created records in teardown. Run the same command with and without the optional provider.
2. Test admitted, skipped, and retryable outcomes through IMAP/Gmail poll jobs, Gmail push history sync, and normalized inbound jobs with mocked transport and the existing queue retry contract. Repeat delivery and verify existing deduplication. Re-run the API-backed poll-now and trusted import-history regressions.
3. Archive the Delta in `.ai/specs/capabilities/inbound-email-admission.md` alongside the implementation and run the configured validation gate.

## Final Compliance Report

The design uses an additive DI service, exact scope matching, the shared ingest command, and existing event, retry, and cursor contracts. No UI, SQL migrations, production dependencies, or new public routes are proposed. Automated coverage spans module absence, isolation, attribution, and entry-point behavior. Runtime validation begins after the prerequisite lands.

## Changelog

### 2026-11-30

- Proposed scoped admission providers as a follow-up to the CRM and thread admission gate.

### Review — 2026-11-30

- Independent reviewer confirmed that registration and ingest changes form one deployable capability.
- Design review checked exact scope, provider cancellation, cursor behavior, attribution, and module isolation against current `main` and the prerequisite diff. Implementation remains gated on #10292.
