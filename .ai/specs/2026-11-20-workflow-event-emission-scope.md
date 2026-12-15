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

As of 2026-12-09, no published version tag declares the old demo IDs.
`v0.10.0` and `v0.10.1` shipped the IDs in example definitions. #10139
added the catalog declarations on `main` after `v0.10.1`. Backport #10783
also added them to `release/v0.9.x` after `v0.9.0`, and `release/v0.10.x`
has no such declarations.

The migration updates matching Sales Pipeline v1 seed activities in place and
requests a query-index refresh for workflow definitions. Modern imports record
their creator. Older rows lack a seed marker, so the migration also checks the
shipped name and metadata. The upgrade notes cover saved copies and historical
definitions that require manual updates. Sales keeps the same approval IDs for
existing subscriptions. [Workflow example event IDs](../../upgrade-notes/unreleased/2026-12-11-workflow-example-event-ids.md)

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
- The PostgreSQL migration test covers both historical activity shapes,
  customized names, imported and module-owned definitions in other tenants,
  repeat execution, and the forward-only rollback.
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
