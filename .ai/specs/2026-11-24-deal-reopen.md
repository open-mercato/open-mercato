# Reopen a closed CRM deal

Extends the [CRM deal closure integrity spec](2026-10-22-crm-deal-closure-integrity.md).

## 📝 TLDR

[PR #10553](https://github.com/open-mercato/open-mercato/pull/10553) implemented and merged **Reopen deal** on November 30, 2026. Authorized CRM operators can return an eligible closed deal to active work from its detail page. This is the source design for the [archived capability](capabilities/crm-deal-reopen.md). The [implementation record](../runs/2026-11-24-deal-reopen.md) tracks the completed steps.

## 📝 Problem Statement

Before #10553, the Lost confirmation referred to `sales.reopen` without a registered Customers permission or a dedicated action in the deal detail header. Operators needed a permission-gated action that updated the status, stage and stored loss details together. [Issue #4330](https://github.com/open-mercato/open-mercato/issues/4330)

The design follows the record-level placement of Dynamics 365 Sales, where operators can see the current outcome before reopening the deal. [Dynamics 365 Sales guidance](https://learn.microsoft.com/en-us/dynamics365/sales/close-opportunity-won-lost-sales#reopen-a-closed-opportunity)

## Delivered design decisions

| Question | Implemented behavior | Rationale |
| --- | --- | --- |
| Which stage receives the deal? | The operator selects an open stage in the current pipeline. A deal without a pipeline reopens without a stage. When the pipeline has only terminal stages, the dialog explains why submission is disabled. | The operator chooses where to resume work. |
| What does the permission cover? | The dedicated action requires both `customers.deals.manage` and `sales.reopen`. Generic closed-to-open updates and closure undo also require both grants. | Reopening must have one server-side authorization boundary, including audit replay (#11498). |
| Who receives the grant? | Customers admin defaults include `sales.reopen`. Other roles can receive it explicitly. Standard ACL wildcard matching applies. | Administrators can delegate reopening separately from general deal editing. |

## 📝 Delta

### Capability: crm-deal-reopen

#### ADDED Requirement: Reopen a closed deal from its detail page

The system SHALL let an authorized operator move a closed deal to an open stage in its current pipeline.

##### Scenario: Reopening a closed deal

- WHEN a user with both permissions confirms a valid destination for a closed deal
- THEN the deal becomes open in that stage, its current closure outcome and loss details clear, and its forecast close date is preserved

##### Scenario: Reopen permission is absent

- WHEN a user can edit a deal but lacks the reopen grant
- THEN the detail page hides Reopen deal and the reopen endpoint rejects the request

##### Scenario: The supplied version is stale

- WHEN the deal has changed since the operator loaded it
- THEN the action returns the standard optimistic-lock conflict and offers refresh

#### MODIFIED Requirement: Lost confirmation describes how to recover a deal

The confirmation SHALL describe the Lost transition and the availability of the dedicated Reopen deal action to authorized users.

##### Scenario: Confirming a loss

- WHEN an operator opens the Lost confirmation
- THEN the warning refers to the Reopen deal action and its permission

Frozen by [`TC-CRM-4330-deal-reopen.spec.ts`](../../packages/core/src/modules/customers/__integration__/TC-CRM-4330-deal-reopen.spec.ts).

## 📝 Architecture

Customers owns and registers `sales.reopen`, including for deployments that omit the Sales module. The detail response resolves `viewer.canReopenDeal` against the deal's tenant and organization when the deal is closed. The optional flag lives in the request-specific viewer block outside the shared detail cache. The API independently authorizes access to the deal and action.

The `customers.deals.reopen` command reuses the deal update and undo logic with a server-side reopen intent. It locks and reloads the deal row inside the write transaction, then checks permission, version and eligibility. The detail header and command share the closed-deal classifier, which covers explicit outcomes and recognized closed statuses, including legacy aliases. Undo restores the previous deal state through the existing audit path. Before restoring a closed deal to an open snapshot, it reloads the scoped row under a write lock in the transaction and requires the same reopen grants before mutation or side effects. Generic status/outcome updates also check a supplied optimistic version after their locked refresh; stage-only edits preserve closure state. Reopening uses normal update events and records a stage transition when the destination stage changes.

## 📝 API Contracts

`POST /api/customers/deals/reopen` accepts `{ id: UUID, pipelineStageId: UUID | null }` and returns `{ ok: true }` with operation metadata for the existing undo action. The route publishes an OpenAPI operation and invokes the mutation-guard registry as an update with the destination, the open status and the closure reset fields. Guard modifications may change the destination, which the command validates again.

The command uses the same effective-stage resolver as deal detail for legacy pipeline assignments. It requires a valid open destination in the deal's tenant, organization and effective pipeline, and persists the resolved pipeline assignment. A pipeline-free deal uses a null destination and clears any legacy stage label. The command sets the status to `open` and clears `closureOutcome`, `lossReasonId` and `lossNotes`. It preserves the forecast close date. Out-of-scope deals return `404`, missing grants return `403`, and invalid or terminal destinations return `400`. A stale version or a repeated request after reopening returns `409`.

## 📝 UI/UX

The detail header offers **Close deal** on open deals and **Reopen deal** on eligible closed deals for authorized operators. The localized dialog uses the stages already loaded for deal detail and presents open destinations only. It uses the existing unsaved-edit confirmation, supports Escape and Cmd/Ctrl+Enter, and disables submission while the request is pending. The client sends the deal's version with the guarded mutation. A successful reopen shows a confirmation and reloads the detail. Errors use the shared conflict UI or a localized flash message.

## Migration & Backward Compatibility

The delivered endpoint and ACL feature are additive. Request shapes remain unchanged. The #11498 security correction tightens authorization: generic CRUD, import, AI and Kanban updates and audit undo that reopen a closed deal require both `customers.deals.manage` and `sales.reopen`. Ordinary edits and undo that retain closed state keep their existing permissions. Clients must handle 403 and operators must explicitly grant reopening to intended actors, including integration accounts; wildcard policy remains unchanged. No vulnerable compatibility bridge is retained. Deprecation steps 1–3 are waived under the Emergency Security Exception (`waiver_by: "@pkarw"`) covering source PR #12982 (superseding #12878) and its automated `release/v0.11.x` backport with the `security` label. See [the exception record](../../upgrade-notes/security-exceptions/2026-12-16-deal-reopen-authorization.md) and [migration note](../../upgrade-notes/unreleased/2026-12-16-deal-reopen-authorization.md). The change required no schema or data migration. Existing tenants can assign the new feature through role settings or sync the updated admin defaults with `yarn mercato auth sync-role-acls`. Existing `sales.*` and `*` grants can match the new ID. `customers.*` grants deal management and requires a separate reopen grant.

## 📝 Integration coverage

The merged [API and browser regression suite](../../packages/core/src/modules/customers/__integration__/TC-CRM-4330-deal-reopen.spec.ts) covers the Lost warning, reopening a won deal with the keyboard, retaining the chosen stage after reload, an all-terminal pipeline, and reopening a pipeline-free legacy loss with closure-field reset and undo. It covers inferred legacy pipelines, invalid destinations, stale versions, concurrent and sequential duplicate requests, permission denial in the UI and API, cross-organization denial and denial of generic reopening without the reopen grant while ordinary editing remains allowed. The #11498 regression adds closure undo through the audit HTTP endpoint: denial leaves the persisted status and version unchanged, then granting `sales.*` allows the same actor to undo. Hosted source run49913474924/job153838222661 executed all eight reopen scenarios successfully, including this closure-undo case; focused command tests cover denied/allowed replay, no side effects on denial, refreshed state, and stale generic versions.

## Delivery and related work

All deal-reopen delivery steps are complete in [#10553](https://github.com/open-mercato/open-mercato/pull/10553). The [status vocabulary change](https://github.com/open-mercato/open-mercato/pull/9815) and [actual close-date design](https://github.com/open-mercato/open-mercato/pull/10547) are tracked independently. There are no remaining implementation steps in this source design.

## Changelog

- **2026-11-24** — Recorded the deal-reopen design for issue #4330.
- **2026-12-04** — Reconciled the source design with #10553 and linked the archived capability and implementation record.

- **2026-12-16** — Reconciled #11498 generic and replay authorization correction.
- **2026-12-17** — Recorded `@pkarw` Emergency Security Exception waiver covering bundled PR #12982 (superseding #12878) and its `release/v0.11.x` backport.
