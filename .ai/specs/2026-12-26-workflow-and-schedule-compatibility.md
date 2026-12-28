# Workflow and schedule compatibility

## Overview

The automation changes in #14415 preserve the portal task contract and existing import validators while bounding persisted writes.

## Scope

This change extends the [workflow editor](2026-07-26-workflows-ux-redesign.md), [task completion](2026-11-11-workflow-user-task-completion-surface.md) and [scheduler trigger](2026-12-07-scheduler-trigger-providers.md) contracts. It changes no database columns, permissions or URLs.

## Public contracts

1. Portal list, detail and completion endpoints retain the documented task row. Each response explicitly selects customer-facing values. The following fields are present with a JSON null value.

   - Assignment and history fields include `assignedToRoles`, `claimedBy`, `claimedAt`, `escalatedTo`, `escalatedAt`, `completedBy`, `comments`, `reassignedBy`, `reassignedAt` and `reassignReason`.
   - Internal links include `branchInstanceId`, `entityTypes`, `entityBindings`, `proposalId` and `completion`.

   Only a successful completion response can populate `completedBy`, and only when the stored actor matches the authenticated assignee. Access still requires customer authentication, organization membership, entity ownership and the appropriate feature. Read access alone never authorizes completion.

2. Workflow creation, instance starts and trigger creation discard unknown top-level keys, including body-supplied scope. Definition and draft updates keep their existing strict outer schemas. The server supplies organization, tenant and ownership metadata. Normal metadata and effective dates still round-trip.

3. Definition writes and personal draft writes validate UTF-8 bytes of compact JSON after parsing. Additional `metadata.editor` fields share 65,536 bytes including keys. Samples, annotations and fixtures keep their independent limits. The draft `definition` object accepts incomplete graphs and extension fields up to 1,048,576 bytes in total. The routes return 400 before persistence when these limits fail. Definition commands and AI authoring use the same write validators. Guard-modified drafts are checked again.

4. An interval is schedulable when it meets the one-minute minimum and its next date fits the JavaScript Date range from the supplied base time. The scheduler still rounds older sub-minute intervals up to one minute at execution. The scheduler and data sync use the same bounded helpers. An interval of `4000d` is valid for current dates. A duration of `999999999d` cannot be scheduled.

## Migration & Backward Compatibility

One-time API-key issuance uses `actingUserId` for a human's live ACL cap. The optional `sessionUserId` input remains a deprecated alias through at least 0.14.0; the issuer normalizes it to `actingUserId` without persisting a session binding. Blank supplied identities and mismatched aliases are refused before issuance. Explicit workflow grants retain independent least-privilege roles with no acting user; manually initiated runs carry the initiator's live ACL cap.

Existing routes, field names, import paths and schema exports remain available. Clients should use `canComplete` on detail for action availability, and treat null history fields as unavailable. Refresh cached portal task rows during rollout. No client should rely on staff or host links being available in the portal.

Legacy workflow schemas continue to validate previously accepted content including older large drafts. Existing records stay readable. Before resaving an oversized draft, retrieve the existing draft, keep a copy and shrink its extension data or graph. The original remains intact on refusal. Clients can apply the write policy before submission.

| Existing helper | Write-time replacement |
|---|---|
| `workflowMetadataSchema` | `workflowMetadataWriteSchema` |
| `createWorkflowDefinitionInputSchema` or its checked variant | `createWorkflowDefinitionWriteSchema` |
| `updateWorkflowDefinitionInputSchema` or its checked variant | `updateWorkflowDefinitionWriteSchema` |
| `workflowDefinitionDraftDataSchema` | `workflowDefinitionDraftDataWriteSchema` |
| `upsertWorkflowDefinitionDraftInputSchema` | `upsertWorkflowDefinitionDraftWriteSchema` |
| `parseScheduleInterval` | `parseBoundedScheduleInterval` |
| `isValidScheduleInterval` | `isValidBoundedScheduleInterval` |

Keep the original helpers for historical payloads and pure duration conversion. Their use as write validators is deprecated. Keep this bridge through the next minor release, with no removal before 0.14.0. No removal is scheduled. Operators should correct any schedules whose next date cannot be represented before reactivation.

## Verification

- Check personal draft reads and saves, effective dates, metadata ownership, unknown scope stripping, exact byte limits and multibyte content.
- Exercise portal list, detail and completion with a privileged internal row and an ordinary customer receipt. The existing TC-WF-048 and TC-WF-070 cases cover customer completion.
- Check long intervals, the last representable date, invalid base times and overflow in the scheduler and data sync.

## Changelog

- 2026-12-26 — Documented the compatibility bridge, persistence budgets and migration for #14415.
