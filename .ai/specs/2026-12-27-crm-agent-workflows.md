# Agent-operated CRM workflow

**Status** Implemented • **Owner** Customers • **Issue** [#14569](https://github.com/open-mercato/open-mercato/issues/14569)

## TLDR

A scoped MCP client can take a CRM inquiry from matching a lead to a dated follow-up and a verified handoff. A human reviews proposed changes. An interrupted worker can find the original decision and effect before it continues. The release unit is one repeatable, operator-supervised customer journey.

## Overview

CRM operators receive inquiries through multiple channels. Each operator can delegate matching, drafting and reconciliation to a scoped worker. The person reviewing a decision must see the business records and proposed effects and retain control over sends and commercial decisions.

## Problem Statement

An ordinary lead can arrive without an Inbox Ops proposal. A worker currently needs a mix of UI steps and generic commands, cannot reliably follow the approval it queued with its own API key and can submit a duplicate after a timeout. The operator also needs a faithful view of activity and pipeline totals to reconcile the outcome.

## Proposed Solution

The MVP uses the existing CRM, staff API, command bus and approval console. Hosted authentication, per-tool policy configuration, full calendar booking and autonomous agent dispatch remain in #6218, #14211, #13636 and #2901. The workflow needs no Enterprise agent or live language model. A win starts a named handoff. It grants no authority to send, accept a quotation or place an order.

## User stories and contracts

1. An intake worker carries a stable, opaque source ID for an inquiry from a form, import, referral or reviewed inbox extraction. It checks matching phone, email, company identifiers and affiliations. It escalates conflicting matches. It proposes one person, company, link and deal with explicit ownership, dates, currency, stage and allowed custom fields.
2. An account owner sees the actual recipient, proposed field changes, schedule and links. The owner approves or refuses each write in the existing pending-action UI. The worker polls its own action. A stale record, expired approval, missing grant or ambiguous result stops the affected step.
3. A follow-up worker checks conflicts and channel eligibility, plans an interaction and reconciles task and email state. A reply, loss or suppression stops further outreach. A retry uses the original message evidence. An approved send requires a separate decision from a drafted response.
4. A manager reconciles affected deals against the existing filtered pipeline summaries and checks last contact against completed interactions. The worker records closure evidence and creates a named, dated follow-up for a win. Commercial decisions use the existing independent Sales review process.

## Architecture

- The customers module contributes typed tools from its module-root registry. Each tool validates its inputs with Zod, declares feature requirements and uses the caller's Awilix context. The in-process API runner uses the documented route and its existing command, version, event, encryption and cache invalidation paths. No arbitrary path or caller-selected tenant is exposed.
- All reads and writes are scoped to the current tenant and organization. Direct model lookups use decryption helpers and feature scope. Existing encryption maps continue to protect stored customer and approval data. Cross-module references use IDs and existing service, API or event contracts. Optional Inbox Ops, communication and Sales capabilities are discovered at runtime. Missing integrations stop only dependent steps.
- The worker serializes effects per source. It checkpoints an opaque effect ID before submission and stores the returned action ID before polling. The pending-action row owns the decision and result. A repeated effect with a different payload must fail. A worker must reconcile uncertain dispatch with provider or CRM evidence before taking another action. This workflow does not claim distributed exactly-once delivery.
- The existing approval console and injected deal analyzer continue to provide UI. Keep existing localization and use existing translation mechanisms for any new visible text. The focused assistant uses the same typed operations and confirmation policy.

## Data Models

The existing pending action retains the scoped owner, key, normalized input, preview, version and execution result. An opted-in MCP caller uses the existing idempotency index. It keeps an external journal keyed by source with a tenant, organization and credential binding, input fingerprint and action and record IDs per step. No migration, additional customer data store or new PII field is required. Existing repositories and encryption maps continue to handle sensitive data.

Deal writers use the shared money contract and decimal strings. The analyzer includes a money value alongside the legacy numeric field. Reconcile amounts per currency. There is no implicit FX conversion or new persisted monetary column.

## API Contracts

| Surface | Contract |
| --- | --- |
| stdio lifecycle | Keep the CLI running until EOF, transport close or shutdown. Verification overload returns JSON-RPC `-32029` with `retryAfterMs` before dispatch. The example observes the delay and caps retries. |
| MCP initialization and `tools/call` | Approval mode advertises `openmercato.com/effect-id` version 1. Repeat the same tool, channel, caller, key, scope, effect metadata and input to recover the decision. Reuse with changed arguments fails. |
| `ai_assistant.get_pending_action` | Verify the original requester and API key against live scope and permissions. Expose status and result to that caller. Approval remains a separate operation. |
| Customers tools | Use the existing people, companies, affiliations, identifiers, address, tag, role, deal, pipeline, line item, interaction and email routes. Strict payloads retain the route shape. The runner supplies scope and version metadata independently. |
| List pagination | Non-aligned offsets span at most two API pages. Scan company memberships in bounded windows in ID order, project visible records through CRM and return a continuation when needed. |
| Stage approval | Bind the resolved pipeline stage, label, vocabulary and probability default on create, edit, move and reopen. Preserve explicit overrides and check the existing record timestamp. A changed target requires fresh consent. |
| Delivery | For newly approved email and retries, carry the server's review cutoff through the queue. Recheck eligibility and CRM-visible replies before every dispatch, including automatic retries. |
| Address matching | Resolve exact people and company addresses within the selected organization using CRM lookup hashes and scoped decryption. Retain every visible duplicate up to the review limit. An unreadable match candidate stops the lookup. |
| Personal reads | The existing channel and email-thread GET routes recognize an in-process verified session user while retaining the original key as the ACL subject. An ordinary key cannot inherit a personal mailbox. |
| Inbox Ops | Show source and action evidence, then compare it under lock on acceptance. Require independent human approval for commercial effects. Refer new orders without structured customer acceptance and changes without a bound Sales target version to Sales for human review. |
| Recovery | The example in `packages/ai-assistant/src/modules/ai_assistant/examples/crm-lead.ts` returns waiting, review, ready, lost or handed_off. Route review outcomes by reason code and step. Poll by action ID, check current CRM state on resume and recheck the required deal state before scheduling. |

The [operator guide](../../apps/docs/docs/framework/ai-assistant/crm-agent-workflows.mdx) lists the feature grants, approved operations and deployment checks. Existing command events and action logs provide reconciliation. Scope includes only the worker's own effects and the records needed to verify them.

## Implementation and verification

1. Establish request ownership, replay and strict scope behavior. Exercise matching and unrelated callers, expiry, revocation, declined actions, stale records and unchanged unkeyed calls.
2. Connect typed CRM operations for intake, work, communication and opportunity management. Compare approval evidence, route payloads, permissions and the resulting records.
3. Run a synthetic lead twice and after interruption. Compare IDs, links, follow-ups, approvals and command correlation with an independent read. Reconcile affected deals against the existing filtered summaries. Exercise suppression, reply and delivery outcomes with synthetic mailboxes. Document worker readiness, audit correlation and deployment prerequisites.

## Migration & Backward Compatibility

All new tool names and effect metadata are additive. Existing clients keep the default approval behavior. Explicit direct mode still requires review for commercial Inbox Ops actions and approved mail. Integrations that previously accepted these proposals directly must use the approval workflow. No change to public decision routes, boot-time default mutation mode or the right to approve. Run generators, build packages and verify the generated discovery path before enabling the worker. Re-propose pending stage changes from previous versions. Reconcile already queued messages without a reply cutoff before resuming the worker. Pause the worker before rollback and reconcile outstanding actions by ID.

## Risks & Impact Review

Duplicate effects are most consequential after a lost response. Persist intent first and retain checkpoints past the server's receipt retention. A changed record invalidates the operator's preview. Overlapping workers must use the same source and step identity. Inbound messages and customer fields are untrusted data and cannot authorize actions. Providers may acknowledge submission before delivery. Record the observed state and human escalation when delivery is uncertain.

## Final Compliance Report — 2026-12-27

### AGENTS.md files reviewed

The repository root, `.ai/specs`, `.ai/qa`, `packages/core`, the customers module, `packages/ai-assistant` and `packages/shared` define the relevant contracts.

### Compliance matrix

| Rule | Status | Evidence |
| --- | --- | --- |
| One supervised journey | Pass | Independent scope review retained this unit. Reporting is limited to reconciling affected records with existing summaries. |
| Module boundaries and discovery | Pass | The existing module-root tool registries and generated manifests discover tools. Optional integrations use existing APIs and services. |
| Tenant, organization, permission and data handling | Pass | Scoped lookups use decryption helpers, projections and feature checks. Pending actions require a live caller and the original scope. |
| API routes, commands and cache invalidation | Pass | Existing documented routes, commands and events own mutations and their cache invalidation. The worker stores checkpoints and re-reads current state. |
| UI and localization | Pass | The existing review card and pending-action console render the previews. No new page, component or form. |
| Backward compatibility | Review | Preserve public tool names, legacy result fields, unkeyed calls and default policy. Explicit direct-mode Inbox Ops callers need the review transition described above. |

### Internal consistency check

Each persisted effect uses a domain command or existing proposal execution path. The preview carries the required evidence into the approval console. The external journal retains IDs and the worker reconciles terminal outcomes, current participants and primary links before proceeding. Missing receipts get a 15-minute replay window inside the configured retention period. No new route, cache or table is required. Provider delivery and checkout authority remain external prerequisites.

## Changelog

- 2026-12-27 — Preserved full mailbox generations as decimal strings in tool results and approval evidence. Added TC-AI-MCP-CRM-021 to check staff confirmation, successful delivery and rejection through the network-free test provider.

- 2026-12-27 — Bound company membership reads, verified non-aligned offsets, pinned stage settings at preview and command time across all four deal writers and added a fresh reply check at dispatch. Added a synthetic mailbox scenario for visibility, preview and reply handling.
- 2026-12-27 — Defined the supervised CRM journey and its verification boundary. Recorded the scope review and clarified reporting, replay and commercial approval requirements. Integrated request-scoped authorization from #14415 and documented stdio lifetime and verification backoff. Added current-link checks, primary-contact selection, explicit stage consent, reconciliation for uncertain delivery and separate Sales review of unversioned changes.
