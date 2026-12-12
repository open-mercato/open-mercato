# Readable view-only forms

## TLDR

People who may view a record must be able to read its values. Today `CrudForm` dims its read-only body and covers it with a blurred layer. This proposal places the supplied view-only notice above legible fields while preserving the existing prevention of editing and submission.

Refs #11227.

## Overview and Problem Statement

Issue #11227 reports that permitted record data is hard to read beneath an overlay. The reported Catalog Services page belongs to unmerged #9092, but the owning `CrudForm` implementation and Customer Groups consumers already exist on main. `CrudForm.tsx` applies `opacity-70`, background coverage and backdrop blur to its read-only body. This is one shared presentation capability; it does not depend on Catalog Services landing.

## Resolved assumptions (autonomous defaults)

| Question | Decision | Rationale |
| --- | --- | --- |
| Apply only to Services or all read-only forms? | Change the existing shared wrapper. | The issue explicitly names other consumers and shared presentation. |
| Enable interaction with custom widgets? | Preserve existing pointer, focus, keyboard and submit guards. | Removing visual obstruction must not create new writes. |
| Change the public prop name? | Keep `readOnlyOverlay` and render its content above the body. | Existing consumers keep compiling and supplying their own translated notice. |
| Add a notice when none is supplied? | Render no empty notice. | Avoid inventing user-facing copy or an empty card. |

## Proposed Solution

Render the existing notice in normal document flow before the read-only body. Remove the body dimming, blur and covering layer. Keep the form values and current layout, permission checks, guarded injection context, mutation guards and absence of Save/Delete actions. Editable mode keeps its current rendering.

A separate display-only page per consumer would duplicate layout and field logic. Converting every custom widget to a new display contract is beyond this presentation change.

## Delta

### Capability: crud-form-read-only

#### MODIFIED Requirement: Readable read-only form presentation
The system SHALL show read-only form values at their normal contrast, without a covering layer, and SHALL place supplied view-only notice content above the body.

##### Scenario: View-only user opens a record
- WHEN a form renders with `readOnly` and a supplied notice
- THEN the notice precedes the body in document flow and no blur, dimming or covering layer obscures the fields.

##### Scenario: No notice supplied
- WHEN a read-only form has no `readOnlyOverlay` content
- THEN the values remain visible without an empty notice card.

Frozen by: `packages/ui/src/backend/__tests__/CrudForm.render.test.tsx`

#### ADDED Requirement: Preserved read-only write prevention
The system SHALL retain existing pointer, focus, keyboard and submit prevention for read-only form bodies and SHALL hide Save and Delete.

##### Scenario: Read-only submission attempted
- WHEN a user attempts Enter, Cmd/Ctrl+Enter or native form submission in read-only mode
- THEN no submit callback or mutation executes and Save/Delete remain absent.

##### Scenario: Editable form
- WHEN `readOnly` is false
- THEN editing and submission continue normally and no view-only notice appears.

## Architecture

The change belongs entirely to `@open-mercato/ui` and the existing `CrudForm` wrapper used by grouped and ungrouped layouts. Existing module consumers receive the corrected presentation through the real shared call site. No new module, provider, dependency or registry is introduced.

### Frontend Architecture Contract

| Surface | Boundary and data owner |
| --- | --- |
| Existing backend record pages | Existing route roots and API reads remain owners of permissions and record data. |
| `CrudForm.tsx` | Existing client component owns form state, DOM focus and submit prevention; no new client root or provider. |

The existing large shared component is retained for this focused wrapper change; no new component family or heavy import is added. Budgets: zero new client roots, providers or runtime dependencies; no added requests; static client-boundary check and production build evidence where available. Hydration and interactions are covered through a real Customer Groups read-only edit route and the shared form tests.

## Data Models and API Contracts

No entity, migration, API request/response, permission ID or tenant-scoping change. Integration tests create their own role, user and customer-group fixtures through existing APIs and clean them up. No new API path is introduced.

## Migration and Backward Compatibility

Keep `readOnly` and `readOnlyOverlay` prop names, types and optionality. The notice content remains caller-owned and translated. Only the placement of the supplied node changes, as explicitly requested in #11227. Existing read-only write protection and editable behavior remain in place. Rollback is a presentation-only code revert; stored data needs no migration.

## UI/UX

Use the existing notice supplied by the caller, in flow above the body, with design-system spacing. Read-only fields retain their original foreground and background. Test long translated notices at 320 px and 1440 px; the notice must not overlap the first field. Empty, loading and error states keep existing handling. No new strings, icons or status colors.

Research: [React-admin Show](https://marmelab.com/react-admin/Show.html) uses readable field layouts for display views; its [input documentation](https://marmelab.com/react-admin/Inputs.html#readonly) separates mutability from visual presentation. This proposal reuses our shared form instead of adopting another framework or its authorization model.

## Risks & Impact Review

| Severity | Failure scenario | Mitigation and residual risk |
| --- | --- | --- |
| High | Removing a covering layer permits a custom widget mutation. | Preserve pointer/focus/keyboard guards and submit early return; regress custom control and native submit attempts. Server authorization remains authoritative. |
| Medium | Existing notice nodes assume centered positioning. | Exercise an existing Customer Groups notice and long text in narrow and wide viewports. Supplied custom content can still have its own layout. |
| Low | Grouped and embedded layouts diverge. | Exercise both shared-wrapper call sites and preserve action behavior. |

## Integration Coverage

- Existing Customer Groups detail/update APIs: create test-owned fixtures, read back the group, and verify no update is sent from a view-only form; existing server permission checks remain unchanged.
- `/backend/customer-groups/<id>/edit`: viewer sees readable data and notice, no Save/Delete, keyboard cannot submit; manager can edit normally.
- Shared grouped and ungrouped form regressions: supplied/absent notice, presentation and blocked writes. No Catalog Services path is claimed tested before #9092 lands.

## Final Compliance Report

Design reuses the shared component, preserves the public prop and data contracts, and introduces no schema, API, ACL, provider or dependency changes. Independent review, integration execution and production validation are implementation gates, not completed design evidence.

## Changelog

- 2026-11-30: Initial proposal for #11227, based on main 581e904cc8.

## Phasing

One phase delivers readable view-only presentation with unchanged editing prevention.

## Implementation Plan

1. Characterize existing read-only presentation, blocked submission and editable behavior; run green before changing production code and commit the characterization alone.
2. Move the notice into normal flow and remove visual obstruction; update characterization and cover grouped/ungrouped and absent-notice cases.
3. Add self-contained route integration coverage, exercise viewport and keyboard states, and run the configured validation gate.
4. Archive the Delta into `.ai/specs/capabilities/crud-form-read-only.md` and obtain independent final review.
