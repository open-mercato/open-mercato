# Workflow event emission scope

## TLDR

Workflow authors can emit events whose owning module explicitly allows tenant-authored
payloads. The executor and the checkout and query-index subscribers use server-owned scope.

## Overview and Problem Statement

`EMIT_EVENT` previously treated nearly every event name as a workflow target. Its payload
could supply scope read by checkout and query-index subscribers that perform privileged
work. A workflow author could also invoke privileged subscribers in their own organization.

## Proposed Solution and Architecture

Add optional `workflowEmittable: true` to event declarations. The executor requires an
exact opted-in ID and excludes private coordination and portal events. The activity picker
suggests the same subset. Shipped demos use workflow-emittable `workflows.example.*`
IDs excluded from triggers and outbound webhook subscriptions. The code-defined
sales approval workflow and its gallery template use the Sales-owned
`sales.order.approval.*` declarations.
The executor stamps both payload and delivery options from the workflow instance and
removes the payload's multi-organization audience.

Gateway and query-index producers pass scope in the existing emit options. Checkout
reads the subscriber's trusted tenant and organization. Query indexing also uses the
additive `eventScope` context field so it can distinguish an absent scope from a trusted
global or tenant-wide reindex. Explicit all-tenant reindex still requires the existing
all-tenant operation flag and tenant scope of null in trusted emit options.

## Data Models and API Contracts

Event declarations and `GET /api/events` gain the optional `workflowEmittable` field.
Workflow configuration, database schema, and subscriber context retain their shape.

## Migration & Backward Compatibility

Arbitrary tenant-authored event names and payload-supplied authority are intentionally
withdrawn. Preserving either path would retain the security defect. For custom workflows,
declare a dedicated workflow-safe event and review its subscribers before enabling
`workflowEmittable`. Use the owning module's authorized API or command for state changes.

The workflow example declarations introduced by #10139 landed after `v0.10.1` and
were absent from the published release catalogs. Earlier releases shipped demo
definitions with the old IDs. A data migration updates matching activities in the
original Sales Pipeline seed while preserving its definition row. Other saved
copies can use the mapping under **Workflow example event IDs** in
[UPGRADE_NOTES.md](../../UPGRADE_NOTES.md). The shipped assets use the new IDs
directly, and Sales keeps the same approval IDs for existing subscriptions.

Upgrade application processes and event workers together. Pre-upgrade jobs without
trusted scope will fail closed after the rollout. Reconcile incomplete payments from the
provider's authoritative state and resubmit necessary index work through supported API
or CLI commands. Do not treat historical event payload scope as trusted.

## Risks & Impact Review

- An opt-in authorizes tenant-controlled event data. Module owners must review all
  subscribers for an opted-in event.
- Old processes still apply their old policy. Coordinate the deployment and reconcile
  failed legacy jobs using authoritative state.

## Coverage and Final Compliance Report

- Workflow executor and activity picker tests cover allowed and refused event names.
- The module ownership test checks first-party event declarations and preserves the
  four existing `ai.*` IDs. Shipped workflow activity tests dispatch the example and
  sales approval IDs through the event executor.
- The PostgreSQL migration test covers original Sales Pipeline rows, matching
  activity IDs, customized event names, other definitions, and repeat execution.
- TC-WF-071 verifies stamped scope and removes authored organization audiences in an
  asynchronous activity rerun. TC-WF-082 verifies rejection through the workflow
  definition, execution, and event history APIs.
- TC-CHKT-019 and TC-CHKT-043 cover actual gateway webhook delivery to checkout.
  TC-QIDX-5723 covers reindex through the event worker, and TC-QIDX-9134 verifies
  that a queued purge preserves another organization’s projection.
- Subscriber tests exercise checkout command scope and query-index scope, including
  legacy jobs that have no trusted scope. Producer tests cover runtime/API and CLI dispatch.
- The privileged state transitions and index operations retain their existing contracts.

## Changelog

- 2026-11-20: Defined workflow emission permission and trusted subscriber scope for #9134.
- 2026-11-29: Corrected workflow example and Sales event ownership for #11194.
