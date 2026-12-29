# Readable view-only forms

## TLDR

A user allowed to view a record must be able to read its complete text, including a description longer than a textarea viewport. Add an opt-in `readOnlyDisplay="readable"` presentation to the existing shared `CrudForm`: built-in text and textarea values become labelled, selectable, wrapping display text, with the supplied notice above the body. Preserve the existing `overlay` default, `fields` presentation, authorization and mutation boundaries.

Refs #11227. This document proposes future runtime work; it does not implement that issue. Runtime PR #11241 is separately claimed and must be reconciled with this design before adoption.

## Overview and Problem Statement

The original issue described an obscured view-only Services form. The shared cause also exists in an existing Customer Groups edit page; this capability does not depend on the previously cited unmerged Services PR #9092.

### Current implementation, verified on 2026-12-17

- [CrudForm](../../packages/ui/src/backend/CrudForm.tsx) accepts `readOnly`, caller-owned `readOnlyOverlay`, and `readOnlyDisplay: 'fields' | 'overlay'`, defaulting to `overlay`.
- Explicit overlay mode wraps the body with pointer/selection suppression, dimming, covering blur, focus blur and keyboard prevention.
- Existing `fields` mode bypasses that wrapper and disables controls through a fieldset and `disabled` field props. Its `setValue` is guarded; submission returns early for every read-only mode. `readOnlyOverlay` is currently ignored in fields mode.
- Record-access metadata with `canEdit === false`, when the caller has not explicitly set `readOnly`, selects `fields` and adds its own translated notice. That automatic choice must remain unchanged.
- The actual [Customer Groups consumer](../../packages/customer-groups/src/modules/customer_groups/backend/customer-groups/[id]/edit/page.tsx) supplies explicit `readOnly`, a translated notice and a built-in description textarea. The old core path is a deprecated re-export, not the implementation.
- Customer people/company v2 pages already opt into `fields`; this proposal does not silently migrate them.

Inherited review 6110274950 on #11240 correctly identified that moving a notice while retaining inaccessible fixed-height textareas does not expose their overflow. Removing blur alone is insufficient.

## Scope and Resolved Assumptions

One capability: readable built-in text and multiline values on an explicitly view-only shared form, adopted first by Customer Groups.

| Question | Decision | Rationale |
| --- | --- | --- |
| Replace every existing overlay? | Add a third opt-in presentation and migrate the named consumer explicitly. | Public defaults and existing modes stay compatible. |
| Make a disabled textarea scrollable? | Render its full value as non-input display text. | Reading no longer depends on focus or dragging a disabled control. |
| Remove all interaction guards? | Permit reading and selection in display text; retain guarded writes and inert custom surfaces. | Readability does not grant editing. |
| Add a default notice? | Use caller-owned notice; preserve existing record-access notice behavior. | Avoid new or duplicated permission copy. |
| Redesign arbitrary custom/rich-text widgets? | Defer universal display renderers; block adoption where a required value remains clipped. | Keep one text-readability fix separate from a widget framework. |

Non-goals: changing existing mode semantics/defaults, automatically changing record-access mode selection, global migration of consumers, a new detail-page framework, provider/API/schema/ACL changes, evaluating unmerged Services runtime, or landing #11241 implementation in this design PR.

## Proposed Solution

Extend the existing optional union to `'fields' | 'overlay' | 'readable'`. With effective read-only state and readable mode:

1. Render supplied `readOnlyOverlay` content once in normal flow above the body. With no supplied node, render no empty card. Preserve the distinct automatic record-access notice; deduplicate only an identical notice node, not guessed translated text.
2. Render visible built-in `text` and `textarea` values as labelled, escaped text from already-loaded values. Preserve newlines and wrap long tokens with semantic typography/spacing. Use content-driven height: no line clamp, fixed maximum height or nested overflow trap. Empty/null values use the established em-dash placeholder. Reuse an appropriate existing UI translation key or add a read-only-specific key in every supported UI locale; never use an input-select key merely to avoid adding the correct text. Never display a fabricated value.
3. Permit browser selection, copying, page scrolling and accessible reading. Do not mount writable inputs for these two field types in this mode. Do not install the overlay's blanket focus blur or blanket key prevention on the readable text container.
4. Keep all other fields disabled and custom field/group/injection content disabled/inert. An inert boundary covers only that custom output, never an ancestor of the readable built-in display blocks. Guard setters, fieldset-management actions and section-mutation callbacks in readable mode as well as existing applicable guards. Do not invoke disabled content through a second unguarded path.
5. Keep the `formReadOnly` submit early return, hidden Save/Delete and authoritative API authorization. Enter, Cmd/Ctrl+Enter, `requestSubmit()` and retained callback references cannot initiate a write. Reading and permitted navigation remain available.
6. Share dispatch across grouped, ungrouped and embedded layouts, respecting existing hidden field/group filtering and section projection. Never render hidden or access-redacted raw values to make them readable.
7. Customer Groups explicitly opts into readable mode only when view-only. A managing user keeps editable controls, validation and optimistic locking.

Never dump opaque custom object values as JSON: they may contain private/hidden data. If a necessary custom/rich-text value cannot be read in its guarded existing presentation, record the gap and retain the prior mode for that consumer until a separately reviewed display adapter exists. This does not block the named built-in description case.

## Delta

### Capability: crud-form-read-only

#### ADDED Requirement: Complete built-in text display

The system SHALL display every visible built-in text/textarea value completely in opt-in readable mode, without a covering layer or clipped input viewport.

##### Scenario: Description exceeds the textarea viewport

- GIVEN a view-only Customer Group with a test-owned description of at least 30 lines, a unique final-line marker, Unicode and a long unbroken token
- WHEN its edit route opens at 320 px and 1440 px, and at 200% zoom
- THEN the complete text including the final marker is reachable by normal page scrolling, wraps without horizontal page overflow and can be selected/copied.
- AND field labels and line breaks remain perceivable to assistive technology.

##### Scenario: Hidden data

- GIVEN hidden fields/groups or server-redacted data
- THEN readable presentation does not reconstruct, reveal or fetch their values.

#### ADDED Requirement: Readable presentation preserves mutability boundaries

The system SHALL deny read-only writes while permitting safe reading.

##### Scenario: Write attempted in readable mode

- WHEN pointer/keyboard activation targets custom controls, fieldset management or injected actions, or a stale field/section callback is invoked
- THEN no setter, section mutation, submit callback or write request executes.
- AND Enter, Cmd/Ctrl+Enter and native `requestSubmit()` do not submit; Save/Delete remain absent.
- AND selecting/copying text and scrolling the page still work.

##### Scenario: Existing modes and editable mode

- WHEN `readOnlyDisplay` is omitted or explicitly `overlay`
- THEN existing overlay behavior and notice placement remain unchanged.
- WHEN explicit `fields` or automatic record-access-driven fields mode applies
- THEN existing disabled controls and notice behavior remain unchanged.
- WHEN effective read-only state is false
- THEN even a supplied readable mode does not change ordinary editing, submission, deletion or optimistic locking.

##### Scenario: Supplied and absent notice

- THEN a supplied notice precedes readable values without overlap, and an absent notice creates no empty card.
- AND an existing record-access notice is not lost or duplicated.

Future regression owner: [CrudForm.render.test.tsx](../../packages/ui/src/backend/__tests__/CrudForm.render.test.tsx). These are acceptance scenarios, not tests already shipped by this design PR.

## Architecture

Reuse `CrudForm` field/group resolution, visibility filtering, `FieldControl` dispatch and mutation guards. A small presentation helper may render the two built-in types but must be shared by grouped and ungrouped call sites. Do not add a page-specific form framework, event bus, cache, provider, registry or runtime dependency.

### Frontend Architecture Contract

| Surface / client file | Existing responsibility | Proposed boundary |
| --- | --- | --- |
| Shared `packages/ui/src/backend/CrudForm.tsx` | Existing client component owns form state, DOM events and guarded mutations. | Reuse that boundary, no provider or new client root. Retain the existing large-component exception, bounded to dispatch plus a small leaf/helper. |
| `packages/customer-groups/src/modules/customer_groups/backend/customer-groups/[id]/edit/page.tsx` | Existing client route owns loaded record, permission decision and submit handler. | Only explicit opt-in; no moved data owner or new client root. Do not expand the existing large route with duplicate field logic. |
| Existing API and backend shell | Existing server authorization, selected scope and route bootstrap. | No boundary or bootstrap change. |

Budgets: zero new client roots/providers/heavy libraries, zero added requests and no additional full-form value serialization. Text rendering is linear in already-loaded visible text length. Long text increases DOM height; preserve page scrolling and measure the 30-line/long-token fixture without adding a virtualized editor.

Before runtime merge, capture client-boundary checks, production build/bundle evidence and hydration/interaction smoke on the Customer Groups route. No new editor import at page/provider root. This design PR provides no runtime/bundle/RAM measurement.

## Data Models and API Contracts

No new entities, columns, migrations, money values, events, jobs or API shapes. Existing permission IDs, each resource’s actual scoping contract, encryption and response redaction remain authoritative. Customer Groups are tenant-wide: their CRUD configuration uses orgField: null and tenantField: tenantId. A nullable organization column records provenance without restricting same-tenant visibility. Display only values the authorized page already received.

The [Customer Groups resource route](../../packages/customer-groups/src/modules/customer_groups/api/customer-groups/route.ts) exports existing CRUD handlers. Runtime tests use its `/api/customer_groups/customer-groups` GET/POST/PUT/DELETE contract and test-owned role/user/group fixtures. No convenience endpoint or bypass of `apiCall`/CRUD helpers. Direct denied updates must remain denied server-side; absence of a client request alone is insufficient authorization evidence.

## Migration & Backward Compatibility

The only proposed public addition is one accepted value in the optional `readOnlyDisplay` union. Keep prop names, optionality, exports, default `overlay`, existing `fields`, `readOnlyOverlay` semantics in both existing modes, `CrudFormGroup.id` values, injection spot IDs and render callback signatures. Record-access denial keeps taking precedence over caller editability and retains its current automatic mode selection.

Customer Groups makes a visible explicit opt-in; release notes must describe that presentation change. No removed contract, deprecation waiver or schema migration. Rollback removes the opt-in without altering stored data. Downstream adoption must be checked before ever removing the new union member; removal requires the standard deprecation protocol.

## UI/UX

Use existing labels and semantic design tokens with newline preservation and long-token wrapping. No hardcoded status colors, arbitrary font/spacing values, new icons or unsafe HTML. Markup-like built-in values display as text; rich-text rendering is outside this MVP.

Notices remain translated caller-owned nodes. Verify long translated notices at both widths without overlap; loading/error/empty states retain existing handling. Other disabled/custom content may remain non-selectable: the complete-text promise applies to the two built-in types, not a universal widget renderer.

## Risks & Impact Review

| Severity | Failure scenario / affected area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| High | Removing overlay protection enables a custom/group/injection mutation. | Keep non-text surfaces disabled/inert; guard setters/section callbacks and server authorization; assert zero callbacks/requests including stale references. | Hostile extension code may issue requests; server RBAC must deny unauthorized writes. |
| High | Fallback reveals hidden field/object data. | Use visible projection only, no raw object serialization; test hidden/redacted values and cross-tenant reads; preserve authorized same-tenant visibility. | Pre-existing API disclosure requires separate repair if found. |
| Medium | Text remains clipped or copying is blocked. | Real 30-line/final-marker/long-token browser checks at both widths/zoom; selection/copy and scroll. | Arbitrary custom/rich-text fields need separate adapter review before adoption. |
| Medium | Global change breaks callers. | Additive opt-in only; tests pin overlay default, fields and metadata-driven selection. | Consumers must deliberately adopt and validate their custom surfaces. |
| Low | Grouped/ungrouped/embedded dispatch diverges or text expands layout. | Shared helper; fixture matrix with hidden groups, loading/error/empty and overflow checks. | Very large already-authorized text can make a long page; no extra fetch or virtualization. |

## Integration Coverage

All following coverage ships with the eventual runtime implementation; none has executed in this design-only PR.

- Shared unit/render matrix: overlay default/explicit, fields, readable and editable; supplied/absent notices; grouped/ungrouped/embedded; text/textarea null/empty/Unicode/markup/newlines; hidden/redacted values; inert custom controls and injected/section callbacks; prevented native/keyboard submission.
- `/backend/customer-groups/<id>/edit`: self-contained viewer/manager fixture, 30-line description/final marker/long token, real browser selection/copy/scroll at 320 px/1440 px/200% zoom, no Save/Delete or viewer write requests. Manager edits another field using its own `updatedAt`.
- `/api/customer_groups/customer-groups`: authorized create/read/cleanup; viewer direct update returns existing denial response with no database change. Cross-tenant reads/writes reveal no fixture data. Same-tenant organization changes preserve tenant-wide group visibility for actors with customer_groups.groups.view; actors lacking customer_groups.groups.manage still cannot write. Do not add organization filtering to make a negative test pass. Use existing auth fixture helpers, never seeded accounts.
- Two independent actor sessions: viewer opens, manager changes description, viewer reloads and reads complete new value but cannot mutate. A manager stale-write regression preserves the optimistic-lock conflict; do not invent a viewer lock token.
- Existing people/company v2 fields consumers and record-access automatic mode: focused regressions retain mode/notice/disabled behavior. Services runtime remains unclaimed before #9092 is available.

## Phasing and Implementation Plan

One phase, with separately reviewable steps:

1. Commit characterization of overlay/fields/metadata modes, editable actions and denied submissions before runtime changes.
2. Add the additive readable mode and shared safe text presentation, retaining custom/injection/write guards; add the complete render matrix.
3. Opt Customer Groups into readable mode and ship self-contained API/browser/authorization/optimistic-lock coverage plus scoped build/type/lint and configured runtime validation.
4. Reconcile #11241 under its own ownership. Update a capability document only after implementation acceptance; do not mark this pending spec implemented or deployed from documentary review.

## Final Compliance Report

One shared presentation capability, one named first consumer, no runtime changes in this PR. Existing defaults, fields semantics, prop signatures, access denial and scoped data remain preserved; only an optional presentation value is proposed. Money/encryption/DI/cache/event implementation is inapplicable because no data or service boundary changes.

Documentary review verifies current contracts, inherited multiline finding disposition, Markdown/local references and scope cohesion. Future runtime tests, independent implementation review, human QA where triaged and hosted checks remain implementation gates.

## Changelog

- 2026-11-30: Initial proposal for #11227, based on main 581e904cc8; original author and commit preserved from #11240.
- 2026-12-17: Reconciled current fields/overlay and record-access contracts; replaced notice-only approach with additive full text/textarea display; retained separate implementation ownership and future acceptance gates.
- 2026-12-17: Review round 1 clarified custom-output inert boundaries and explicit localized empty-value behavior; neither can disable readable text or introduce misleading values.
- 2026-12-17: Independent review R1 corrected the acceptance oracle to preserve tenant-wide Customer Groups; cross-tenant denial and RBAC write denial remain separate requirements.
