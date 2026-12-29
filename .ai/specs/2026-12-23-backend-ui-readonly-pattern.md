# Backend UI: Consistent Read-Only Pattern for Detail Screens

Extends: .ai/specs/2026-04-06-crm-detail-pages-ux-enhancements.md

## 📝 TLDR

Users holding view-only permissions (for example `customers.*.view` without `*.manage`, or record-level read-only access via `_access.canEdit === false`) still see edit, add, delete, tag-management, message-compose, and history controls across shared detail components and CRM v2/deal detail screens — or can enter edit modes that only fail with HTTP `403`. PR #13537 introduced `DetailReadOnly` and fixed the legacy CRM person/company pages, leaving the shared `packages/ui/src/backend/detail/` components and the remaining CRM detail pages (`companies-v2/[id]`, `people-v2/[id]`, `deals/[id]`) inconsistent. This specification standardizes one monotonic read-only contract across all shared detail components via `DetailReadOnly` context plus optional `readOnly` props, and applies it across the remaining CRM detail screens with unit and Playwright integration coverage.

## 📝 Problem Statement

Issue #12690 reported inconsistent read-only handling across backend screens:

1. **Incomplete shared-UI enforcement (`packages/ui/src/backend/detail/`)**:
   - `DetailReadOnly` and `useDetailReadOnly` are not exported from `@open-mercato/ui/backend/detail` (`index.ts`).
   - Only `InlineEditors` and `CustomDataSection` read `useDetailReadOnly()`. Every other shared detail component (`NotesSection`, `TagsSection`, `AddressesSection`, `AddressTiles`, `AddressEditor`, `AddressCustomFields`, `AttachmentsSection`, `AttachmentMetadataDialog`, `AttachmentDeleteDialog`, `DocumentStructurePanel`, `ActivitiesSection`, `DetailFieldsSection`) ignores `DetailReadOnly` context.
   - Shared `ActivitiesSection` has no `readOnly` prop at all — it always registers a header "Log activity" action via `onActionChange`, exposes empty-state create actions, allows clicking/keyboard-activating activity cards into edit dialogs, and shows Edit/Delete icon buttons (which also lack `aria-label`).
   - `TagsSection` renders a visible disabled Edit Pencil button when `autoSave={false}` and `canEdit={false}` instead of hiding it.
   - `AddressEditor` falls back `addressTypesAdapter?.manageHref` to `'/backend/config/dictionaries'` and renders `<Button asChild disabled={disabled}><Link>` — HTML `<a>` ignores `disabled`, leaving the Settings link clickable even when `canManageSettings={false}` or `readOnly={true}`.
   - `NotesSection` leaves `AppearanceDialog` and inline content editor unguarded if `readOnly` transitions dynamically, and mutation handlers across detail sections lack defensive early returns.
2. **Remaining CRM detail page gaps**:
   - **`companies-v2/[id]`**: Four Zone-1 dictionary dropdowns (`status`, `lifecycleStage`, `source`, `industry` in `formConfig.tsx`) omit `disabled` and stay interactive in view-only mode; `CompanyKpiBar` unconditionally calls `useDealStatusVocabulary()` (firing HTTP `403` on every page load without `customers.deals.view`); `DealsSection` omits `canManage`; `CompanyDetailHeader` unconditionally renders `SendObjectMessageDialog` and `ObjectHistoryButton`, keeps Delete/Save rendered as disabled buttons when `recordAccess.canEdit === false`, and omits `canManageSettings` on `CompanyTagsDialog`; `files`, `activity-log`, `changelog`, and `addresses` tabs stay visible without view permissions; `AttachmentsSection` and `AddressesSection` omit `readOnly` / `canManageSettings`; `usePlannedActivities` and `ActivityLogTab` fire `403` without `customers.interactions.view` / `customers.activities.view`; `?tab=deals` hardcodes a fallback to `'people'` even when `customers.people.view` is absent; `handleSectionActionChange` ignores `null`.
   - **`people-v2/[id]`**: `useBackendChrome()` does not wait for `isReady` (causing premature fallback to `emails` tab); `PersonEmailShareControl` (mounted via `PersonEmailThreadsTab`) omits the `customers.email.share_conversation` check (rendering an interactive toggle that returns `403` while still needing to preserve the read-only teammate share badge); `DealsSection` fires `403` on dictionary custom fields without `dictionaries.view` and displays a Pencil icon link when `!canManage`; `handleSectionActionChange` ignores `null`; `PersonDisplayNameInput` Reset button, `createDisplayNameSection`, `createRelationshipHealthField` Clear button, and `ParentCompanySelectField` Clear button ignore read-only/disabled visibility rules.
   - **`deals/[id]`**: `DealDetailHeader` unconditionally renders `SendObjectMessageDialog` and `ObjectHistoryButton` and links `primaryCompany` without `customers.companies.view`; `ActivitiesSection` omits `canViewLegacyActivities={canViewNotes}` and `InlineActivityComposer` omits `useCanonicalInteractions={!canViewNotes}` (firing `403` on `GET /api/customers/activities` without `customers.activities.view`); `DealDetailTabs` lacks `isAccessReady`; `DealLinkedEntitiesTab` lacks a `readOnly` mode and `canViewItems` guard (showing "Manage linked companies", a disabled "Manage links" button, and dead company links without `customers.companies.view`); `DealPeopleSection` exposes "Add person" and `addNew` without `customers.people.manage`; `DealForm` omits `fieldDisabled` on 5 custom field renderers (`status`, `pipelineId`, `pipelineStageId`, `valueCurrency`, `ownerUserId`), omits `customFieldsManageMode`, unconditionally queries `pipelines` and `pipeline-stages`, and shows the currency dictionary manage link without `dictionaries.manage`.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|----------|-----------------|-----|----------|
| Q1 | Should unauthorized mutation controls be hidden, or rendered disabled with a permission tooltip? | **Hide unauthorized mutation controls** (and prevent click/keyboard edit entry); keep read-only-safe actions (Download, Copy, Preview, Filter, Search, Pagination, Navigation links to permitted screens). Transient in-flight submit states (`isSubmitting`/`disabled`) stay visible+disabled to avoid layout flicker. | Matches PR #13537, #12257, #12258, and `.ai/docs/qa-risk-checklist.md` ("A role that cannot use an action must not see it"). Separates read-only suppression from transient submit disabling. | Reversible |
| Q2 | Should a page-level `<DetailReadOnly>` wrap `<CrudForm>` or related tabs that have independent ACLs (`customers.roles.manage`, `customers.activities.manage`, etc.)? | **No.** Keep independent-permission tabs and `<CrudForm>` hosts (which already receive `readOnly={!canEdit}` + `readOnlyDisplay="fields"` and may embed independent `RolesSection`) outside `<DetailReadOnly>`, while reading `useDetailReadOnly()` monotonically (`Boolean(readOnly) \|\| useDetailReadOnly()`) inside shared `@open-mercato/ui/backend/detail` sections and scoping `<DetailReadOnly readOnly={Boolean(disabled)}>` locally around inline sub-widgets (such as `RelationshipHealthLegacyAlert`). | Prevents `<DetailReadOnly>`'s `key={effective ? 'view' : 'edit'}` from remounting `<CrudForm>` on async chrome hydration/focus and preserves independent `customers.roles.manage` / `customers.activities.manage` grants, while still giving simpler detail pages zero-boilerplate whole-subtree read-only support. | Reversible |
| Q3 | In read-only `AttachmentsSection`, should clicking an attachment open a read-only metadata modal or keep direct download? | **Keep direct download on item click in `AttachmentsSection`** when read-only, while ALSO enforcing `readOnly` inside `AttachmentMetadataDialog`, `AttachmentDeleteDialog`, and `DocumentStructurePanel` for direct callers (such as `AttachmentLibrary`). | Zero breaking change to existing `AttachmentsSection` tests and UX while making metadata/structure modals safe whenever rendered read-only. | Reversible |
| Q4 | Should shared `@open-mercato/ui/backend/detail` enforcement and the CRM v2/deal rollout ship in one spec or two separate specs? | **Keep both in one cohesive spec for #12690**, deferring non-CRM modules (`DataTable`, `PerspectiveSidebar`, `planner`, `staff`, `sales`) to follow-up work. | Issue #12690 asks for one shared pattern proven on the reported CRM detail screens; shipping the shared primitive alongside its primary CRM v2/deal consumers lets Playwright integration and browser QA prove the pattern end-to-end without leaving an untested shared-UI-only PR. | Reversible |

## 📝 Proposed Solution

Standardize on one **monotonic read-only rule** across all shared detail components and CRM detail pages:

1. **Single effective read-only formula**:
   - Export `DetailReadOnly`, `useDetailReadOnly`, `useEffectiveDetailReadOnly(readOnly?: boolean)`, and `DetailReadOnlyProps` from `@open-mercato/ui/backend/detail` (`packages/ui/src/backend/detail/index.ts`) alongside the existing `@open-mercato/ui/backend/detail/DetailReadOnly` path.
   - Every shared detail component computes `effectiveReadOnly = Boolean(readOnly) || useDetailReadOnly()` (for `TagsSection`: `effectiveCanEdit = canEdit && !readOnly && !inheritedReadOnly`; for `DocumentStructurePanel`: `effectiveCanManage = allowManage && !effectiveReadOnly`).
   - Because `DetailReadOnly` merges `inherited || readOnly`, nesting `<DetailReadOnly readOnly={false}>` inside `<DetailReadOnly readOnly={true}>` can never re-enable mutations.
2. **Consistent UI & defensive runtime enforcement in every shared detail component**:
   - Hide all mutation triggers (Add, Create, Edit, Delete, Upload, Manage links, Appearance edit, Tag edit, Extract structure) when `effectiveReadOnly` is `true`.
   - Disable click-to-edit and keyboard (`Enter`/`Space`) edit activation and omit `role="button"` / `tabIndex={0}` / `cursor-pointer` so view-only users cannot enter edit mode.
   - Emit `onActionChange(null)` (and clean up on unmount) so host tab bars never display stale header Create/Add buttons.
   - Reset open edit/composer/dialog state via `useEffect` if `effectiveReadOnly` transitions from `false` to `true`, and guard every mutation callback with `if (effectiveReadOnly) return`.
   - Distinguish `readOnly` (hide settings/add triggers in `AddressEditor`) from transient `disabled` (submitting state keeps layout stable).
   - Preserve all read-only-safe interactions: Download, Preview, Copy resized URL, Extracted text preview, Search/Filter, Pagination ("Load more"), Tree expand/collapse, Refresh, and `mailto:`/`tel:`/`https:`/navigation links.
3. **CRM v2 & Deal detail page alignment**:
   - Wait for `useBackendChrome().isReady` before evaluating feature grants or falling back tabs (`CompanyDetailTabs`, `PersonDetailTabs`, `DealDetailTabs`).
   - Gate every header action (`SendObjectMessageDialog` on `messages.compose`, `ObjectHistoryButton` on `audit_logs.view_self`, Delete/Save on `canEdit` combining `*.manage` + `recordAccess.canEdit`, Tag settings on `customers.settings.manage`, company links on `customers.companies.view`).
   - Gate every tab's visibility and data fetches on its corresponding view ACL (`customers.people.view`, `customers.companies.view`, `customers.deals.view`, `customers.interactions.view`, `customers.activities.view`, `attachments.view`, `audit_logs.view_self`, `dictionaries.view`, `customers.pipelines.view`).
   - Forward `disabled` in all `formConfig.tsx` and `DealForm.tsx` custom field renderers without wrapping `<CrudForm>` in `<DetailReadOnly>`, scope `<DetailReadOnly readOnly={Boolean(disabled)}>` locally around `RelationshipHealthLegacyAlert`, keep `RolesSection` governed by `customers.roles.manage` + optional `readOnly`, and pass explicit `readOnly` / `canManage` props to independent-permission tabs.
   - Preserve provider-less caller safety: sub-components reading `useBackendChrome()` treat `payload === null` (no `BackendChromeProvider` mounted, e.g. isolated unit tests) according to explicit optional prop defaults rather than unexpectedly failing closed.

## 📝 Delta

### Capability: backend-detail-readonly

#### ADDED Requirement: Shared detail components enforce DetailReadOnly monotonically
The system SHALL enforce read-only mode across all shared `@open-mercato/ui/backend/detail` interactive components (`InlineTextEditor`, `InlineMultilineEditor`, `InlineSelectEditor`, `DetailFieldsSection`, `CustomDataSection`, `NotesSection`, `TagsSection`, `AddressesSection`, `AddressTiles`, `AddressEditor`, `AddressCustomFields`, `AttachmentsSection`, `AttachmentMetadataDialog`, `AttachmentDeleteDialog`, `DocumentStructurePanel`, and `ActivitiesSection`) whenever either an ancestor `<DetailReadOnly readOnly />` or an explicit `readOnly` prop is `true`, hiding mutation controls, clearing `onActionChange` to `null`, preventing edit-mode entry, and keeping read-only-safe controls functional.

##### Scenario: Ancestor DetailReadOnly hides mutations across shared sections
- WHEN a detail view wraps `NotesSection`, `TagsSection`, `AddressesSection`, `AttachmentsSection`, `ActivitiesSection`, `DetailFieldsSection`, or `CustomDataSection` inside `<DetailReadOnly readOnly={true}>` without passing per-component `readOnly` props
- THEN none of the sections render Add, Edit, Delete, Upload, or Manage controls, `onActionChange` receives `null`, clicking or pressing `Enter`/`Space` on records/fields does not open editors, and read-only-safe controls (such as attachment downloads and "Load more" pagination) remain usable

##### Scenario: Nested DetailReadOnly cannot re-enable mutations
- WHEN `<DetailReadOnly readOnly={false}>` is nested inside `<DetailReadOnly readOnly={true}>`
- THEN `useDetailReadOnly()` remains `true` and descendant components stay read-only

##### Scenario: Attachment dialogs and DocumentStructurePanel stay read-only-safe
- WHEN `AttachmentMetadataDialog`, `AttachmentDeleteDialog`, or `DocumentStructurePanel` renders with `readOnly={true}` or inside `<DetailReadOnly readOnly={true}>`
- THEN metadata saves, assignment add/remove, destructive deletion, and structure extraction controls are hidden/blocked, while Download, image preview, Copy resized URL, extracted text preview, Refresh, and structure tree expand/collapse remain usable

#### MODIFIED Requirement: Shared ActivitiesSection supports read-only mode
The system SHALL hide header, empty-state, and per-item create/edit/delete triggers in `@open-mercato/ui/backend/detail`'s `ActivitiesSection` and disable card edit activation whenever `readOnly` or `useDetailReadOnly()` is `true`, while retaining full edit functionality when `false`.

##### Scenario: Shared ActivitiesSection under DetailReadOnly or readOnly prop
- WHEN `@open-mercato/ui/backend/detail`'s `ActivitiesSection` renders with `readOnly={true}` or inside `<DetailReadOnly readOnly={true}>`
- THEN it calls `onActionChange(null)`, hides empty-state Create and per-item Edit/Delete buttons, removes interactive card `role="button"`/`onClick`/`onKeyDown`, and does not mount `ActivityDialog`

Frozen by: `packages/ui/src/backend/detail/__tests__/DetailReadOnly.rollout.test.tsx`

#### MODIFIED Requirement: TagsSection hides the edit button when non-editable
The system SHALL hide the header edit button in `@open-mercato/ui/backend/detail`'s `TagsSection` whenever `canEdit` is `false` or effective `readOnly` is `true`, regardless of `autoSave`.

##### Scenario: Non-editable TagsSection with autoSave disabled hides Pencil trigger
- WHEN `TagsSection` renders with `autoSave={false}` and either `canEdit={false}`, `readOnly={true}`, or `<DetailReadOnly readOnly={true}>`
- THEN no header Edit button is rendered and clicking the tag container does not enter edit mode

Frozen by: `packages/ui/src/backend/detail/__tests__/TagsSection.test.tsx`

#### MODIFIED Requirement: AddressEditor hides settings navigation when manageHref is absent or read-only
The system SHALL render the "Manage address types" settings link in `AddressEditor` only when `addressTypesAdapter?.manageHref` is non-empty and the editor is not in `readOnly` mode (and keep controls visible-disabled rather than hidden during transient `disabled` submit states).

##### Scenario: AddressEditor without manageHref or in read-only mode
- WHEN `AddressEditor` renders with `addressTypesAdapter.manageHref` omitted, or with `readOnly={true}` / `<DetailReadOnly readOnly={true}>`
- THEN the "Manage address types" `<Link>` is not rendered

Frozen by: `packages/ui/src/backend/detail/__tests__/AddressEditor.contact.test.tsx`

#### MODIFIED Requirement: CRM v2 company, person, and deal detail pages enforce view-only and partial permissions
The system SHALL gate header actions, Zone-1 editors/dropdowns, KPI vocabulary fetches, related tabs, and section mutation controls on `companies-v2/[id]`, `people-v2/[id]`, and `deals/[id]` against the viewer's resolved `BackendChrome` feature grants and record-level `_access` metadata so view-only and partial-permission users see no broken write triggers and trigger zero HTTP `403` API errors.

##### Scenario: Company v2 detail page for a view-only user
- WHEN a user with only `customers.companies.view` opens `/backend/customers/companies-v2/[id]`
- THEN Save, Delete, Send message, Version history, Edit tags, and Add/Link/Upload controls are hidden; Zone-1 dropdowns (`status`, `lifecycleStage`, `source`, `industry`) are disabled; tabs requiring ungranted view permissions (`people`, `deals`, `activity-log`, `changelog`, `files`, `addresses`) are hidden; and loading the page triggers zero HTTP `403` responses (including no `/api/customers/settings/deal-status-vocabulary` request)

##### Scenario: Company v2 partial permissions keep independent tabs writable
- WHEN a user holds `customers.companies.view` + `customers.activities.view` + `customers.activities.manage` (without `customers.companies.manage`)
- THEN company identity fields remain read-only while the `Addresses` tab stays visible and allows managing addresses without triggering `403` on `/api/customers/settings/address-format`

##### Scenario: Person v2 detail page for a view-only user and conversation sharing
- WHEN a user with only `customers.people.view` opens `/backend/customers/people-v2/[id]`
- THEN Save, Delete, Send message, Version history, Edit tags, and the conversation-share `<Switch>` (requiring `customers.email.share_conversation`) are hidden while any read-only teammate share badge remains visible, ungranted tabs stay hidden without premature `emails` fallback during chrome hydration, and navigation triggers zero HTTP `403` responses

##### Scenario: Deal detail page for a view-only user and field-level access
- WHEN a user with `customers.deals.view` + `customers.interactions.view` (without `customers.deals.manage`, `customers.activities.view`, or `customers.companies.view`) opens `/backend/customers/deals/[id]`
- THEN Save, Delete, Send message, Version history, closure/reopen controls, stage switching, "Manage links", and dead company links are hidden, and loading the Activities tab triggers zero HTTP `403` responses on `/api/customers/activities`

##### Scenario: Record-level `_access.canEdit === false` and field-level `_access.fields`
- WHEN a user holding `*.manage` opens a company with `_access.canEdit === false`, or a deal with `_access.fields` marking `status`/`pipelineId`/`pipelineStageId`/`valueCurrency`/`ownerUserId` as `read_only`
- THEN `CompanyDetailHeader` hides Save and Delete rather than showing disabled buttons, and `DealForm` disables every `read_only` custom field renderer

Frozen by: `packages/core/src/modules/customers/components/detail/__tests__/DetailReadOnly.crm.test.tsx`

## 📝 Architecture

### Affected Packages & Modules

1. **`@open-mercato/ui` (`packages/ui/src/backend/detail/`)**:
   - `DetailReadOnly.tsx`: export `DetailReadOnlyProps` and `useEffectiveDetailReadOnly(readOnly?: boolean)`.
   - `index.ts`: export `DetailReadOnly`, `useDetailReadOnly`, `useEffectiveDetailReadOnly`, `DetailReadOnlyProps`.
   - `InlineEditors.tsx`: add optional `readOnly?: boolean` to `InlineTextEditor`, `InlineMultilineEditor`, `InlineSelectEditor`; merge with `useDetailReadOnly()`; reset `editing` if `readOnly` becomes `true`; guard `handleActivate`, `handleSave`, DatePicker immediate save, and `renderActions` when `readOnly`.
   - `CustomDataSection.tsx`: add optional `readOnly?: boolean`; merge with `useDetailReadOnly()`; reset `editing` and guard activation/submit when `readOnly`.
   - `DetailFieldsSection.tsx`: add optional `readOnly?: boolean`; wrap fields in `<DetailReadOnly readOnly={effectiveReadOnly}>`.
   - `NotesSection.tsx`: merge `readOnly` with `useDetailReadOnly()`; reset composer, `appearanceDialogState`, and `contentEditor` on transition; gate `AppearanceDialog` and guard all mutation handlers.
   - `TagsSection.tsx`: add optional `readOnly?: boolean`; merge `canEdit && !readOnly && !useDetailReadOnly()`; hide the `!autoSave` header Pencil button when not editable.
   - `AddressesSection.tsx`, `AddressTiles.tsx`, `AddressEditor.tsx`, `AddressCustomFields.tsx`: merge `readOnly`/`disabled` with `useDetailReadOnly()`; add `onActionChange(null)` unmount cleanup in `AddressesSection`; reset open form state and guard `handleEdit`/`handleDelete` in `AddressTiles`; in `AddressEditor`, render the Settings `<Link>` only when `addressTypesAdapter?.manageHref` is truthy and not `effectiveReadOnly`, hide `+` add-type trigger when `effectiveReadOnly`, guard `update`/`handleTypeSubmit`/country picker, and replace raw `border-red-500` with `border-destructive` (DS Boy Scout).
   - `AttachmentsSection.tsx`, `AttachmentMetadataDialog.tsx`, `AttachmentDeleteDialog.tsx`, `DocumentStructurePanel.tsx`: merge `readOnly` with `useDetailReadOnly()`; reset open dialogs on read-only flip; disable/hide metadata edits, assignment add/remove, delete confirmation, and structure extraction while preserving Download, Preview/Copy URL, Extracted text, Refresh, and Tree expand.
   - `ActivitiesSection.tsx`: add optional `readOnly?: boolean` merged with `useDetailReadOnly()`; clear `onActionChange` to `null`; suppress empty-state CTA, card click/keyboard edit, Edit/Delete icons, and `ActivityDialog`; add accessible `aria-label` to Edit/Delete buttons (DS Boy Scout).

2. **`@open-mercato/core` (`packages/core/src/modules/customers/`)**:
   - `components/formConfig.tsx`: forward `disabled` and `canManageDictionaries` in `createCompanyFormFields` (`status`, `lifecycleStage`, `source`) and `createCompanyEditFields` (`industry`); hide Clear/Cancel buttons in `createRelationshipHealthField` and Reset button in `PersonDisplayNameInput` when `disabled`; forward `disabled` in `createDisplayNameSection`; scope `<DetailReadOnly readOnly={Boolean(disabled)}>` locally around `RelationshipHealthLegacyAlert` (never wrapping the whole `<CrudForm>`).
   - `components/detail/CompanyKpiBar.tsx`: pass `{ enabled: canViewDeals && needsVocabulary }` to `useDealStatusVocabulary`; accept optional `canViewActivities?: boolean` to hide activity/tenure tiles when user lacks activity/interaction view permissions.
   - `components/detail/CompanyDetailHeader.tsx`: add optional `canSendMessage`, `canViewHistory`, `canManageSettings` (default `true` for BC); hide Delete/Save when `!(canManageCompany && canEdit)`; forward `canManageSettings` to `CompanyTagsDialog`.
   - `components/detail/CompanyDetailTabs.tsx`, `PersonDetailTabs.tsx`, `DealDetailTabs.tsx`: accept optional `isAccessReady?: boolean` (default `true` for BC) so tab fallback waits until `useBackendChrome().isReady` resolves.
   - `components/detail/DealDetailHeader.tsx`: add optional `canSendMessage`, `canViewHistory`, `canViewCompanies` (default `true` for BC) to gate `SendObjectMessageDialog`, `ObjectHistoryButton`, and company links.
   - `components/detail/DealLinkedEntitiesTab.tsx`: add optional `readOnly?: boolean` merged with `useDetailReadOnly()` and optional `canViewItems?: boolean` (default `true` for BC); hide "Manage links" button, suppress `LinkEntityDialog`, display `entityLabelPlural` instead of `manageLabel` when read-only, and render non-link cards when `!canViewItems`.
   - `components/detail/DealPeopleSection.tsx`: read `useDetailReadOnly()`, accept optional `canCreatePerson?: boolean` (falling back to `payload ? isReady && hasFeature(payload.grantedFeatures, 'customers.people.manage') : true` for provider-less BC) to gate "Add person" and `addNew`.
   - `components/detail/DealForm.tsx`: forward `fieldDisabled` on `status`, `pipelineId`, `pipelineStageId`, `valueCurrency`, `ownerUserId`; gate `customFieldsManageMode`, `pipelinesQuery`, `stagesQuery`, `status` dictionary management, and `valueCurrency` `showManage` on their ACLs (preserving provider-less defaults when `payload === null`).
   - `components/detail/ActivityLogTab.tsx`: accept optional `canManage?: boolean` and `canViewInteractions?: boolean`, read `useDetailReadOnly()`, and skip `useCanManageInteractions` network fetch when `canManage` is provided.
   - `components/detail/PersonEmailThreadsTab.tsx` & `PersonEmailShareControl.tsx`: thread optional `canShareConversation?: boolean`; gate ONLY the owner switch/label/hint on `canShareConversation` while keeping the read-only *"Shared by `<name>`"* badge visible.
   - `components/detail/DealsSection.tsx`: read `useDetailReadOnly()`, gate `useCustomFieldDisplay` `includeDictionaryEntries` on `dictionaries.view` (provider-less default `true`), and render a non-edit navigation icon (`ExternalLink`) instead of `Pencil` when `!effectiveCanManage`.
   - `components/detail/CompanyPeopleSection.tsx`, `RolesSection.tsx`, `AddressesSection.tsx`, `TagsSection.tsx`, `TasksSection.tsx`, `LinkedPeopleSection.tsx`, `PersonCompaniesSection.tsx`, `ParentCompanySelectField.tsx`: support optional `readOnly` (and `useDetailReadOnly()` on sections not nested inside `CrudForm`), hide Clear button in `ParentCompanySelectField` when `disabled || readOnly`, and keep `RolesSection` independent of parent-record `DetailReadOnly` unless an explicit `readOnly` prop is passed.
   - `components/detail/EntityTagsDialog.tsx`: gate the Labels category fetches/writes on `customers.people.view` / `customers.people.manage` (provider-less default `true`).
   - `backend/customers/companies-v2/[id]/page.tsx`: gate on `isChromeReady`, compute full granular ACL flags, pass `canViewDeals` and `canViewActivities` to `CompanyKpiBar`, pass `canSendMessage`/`canViewHistory`/`canManageSettings` to `CompanyDetailHeader`, hide unpermitted tabs without hardcoded `'people'` bounce, guard `usePlannedActivities` and `ScheduleActivityDialog`, pass `canManage`/`readOnly`/`canManageSettings`/`canViewLegacyActivities`/`canViewInteractions` to all tabs, and fix `handleSectionActionChange(null)`.
   - `backend/customers/people-v2/[id]/page.tsx`: gate on `isChromeReady`, pass `isAccessReady={isChromeReady}` to `PersonDetailTabs`, pass `canShareConversation` to `PersonEmailThreadsTab`, pass `canManage`/`canViewInteractions` to `ActivityLogTab`, align `activities` tab visibility with legacy activity permissions, and fix `handleSectionActionChange(null)`.
   - `backend/customers/deals/[id]/page.tsx`: pass `canSendMessage`, `canViewHistory`, `canViewCompanies` to `DealDetailHeader`, pass `isAccessReady={isChromeReady}` to `DealDetailTabs`, pass `canViewLegacyActivities={canViewNotes}` to `ActivitiesSection` (preserving `useCanonicalInteractions` semantics) and `useCanonicalInteractions={!canViewNotes}` to `InlineActivityComposer`, and pass `readOnly={!canEditDeal || !canViewCompanies}` + `canViewItems={canViewCompanies}` to `DealLinkedEntitiesTab`.

### Frontend Architecture Contract

- **Server/Client boundaries**: All modified files are existing `"use client"` interactive detail components/pages or client hooks (`DetailReadOnly`, `packages/ui/src/backend/detail/*`, `companies-v2/[id]/page.tsx`, `people-v2/[id]/page.tsx`, `deals/[id]/page.tsx`). No new `"use client"` route pages are introduced, no Server Components are converted to Client Components, and no server-only imports enter client modules.
- **Client bundle / LOC budget**: Changes are surgical, in-place permission/read-only guards on existing client modules (no new heavy dependencies, no new >300 LOC client files).
- **Verification**: Run `yarn check:client-boundaries` (when configured in package scripts) plus `yarn typecheck` and `yarn build:app`.

## 📝 Migration & Backward Compatibility

Reviewed against `BACKWARD_COMPATIBILITY.md`:

- **Additive public surfaces**:
  - All new props (`readOnly?: boolean`, `canSendMessage?: boolean`, `canViewHistory?: boolean`, `canManageSettings?: boolean`, `canViewCompanies?: boolean`, `canViewActivities?: boolean`, `canViewItems?: boolean`, `canShareConversation?: boolean`, `canManage?: boolean`, `canViewInteractions?: boolean`, `isAccessReady?: boolean`, `canCreatePerson?: boolean`) are optional.
  - Exporting `DetailReadOnly`, `useDetailReadOnly`, `useEffectiveDetailReadOnly`, and `DetailReadOnlyProps` from `packages/ui/src/backend/detail/index.ts` is purely additive; existing direct imports from `@open-mercato/ui/backend/detail/DetailReadOnly` remain unchanged.
  - Provider-less callers (such as unit tests rendering components without `BackendChromeProvider`, where `useBackendChrome()` returns `{ payload: null, isReady: true }`) retain existing editable defaults unless explicit `readOnly` / `can*={false}` props are passed.
- **Intentional UI behavior improvements (non-breaking to TypeScript/API contracts)**:
  - `TagsSection` with `autoSave={false}` and `canEdit={false}` now hides the header Pencil button instead of rendering a disabled button (updated in `TagsSection.test.tsx`).
  - `CompanyDetailHeader` with `canManageCompany={true}` and `canEdit={false}` now hides Delete and Save instead of rendering disabled buttons.
  - `AddressEditor` now renders the "Manage address types" settings link only when `addressTypesAdapter?.manageHref` is provided and not in `readOnly` mode.
- **Unchanged frozen/stable contracts**: All `ComponentReplacementHandles` (`section:ui.detail:*`, `section:customers.*`), UMES injection spot IDs, ACL feature IDs, API routes, event IDs, and DB schemas remain unchanged. Zero new i18n keys are added to `apps/mercato/src/i18n/` or `packages/create-app/template/src/i18n/`. No database migrations or upgrade-notes fragments are required.

## 📝 UI/UX

- **Default / Editable state**: Identical for users holding `*.manage` and editable record access; transient `isSubmitting` states keep buttons visible-disabled without layout jump.
- **View-only state**: All mutation buttons (Save, Delete, Edit, Add, Upload, Manage links, Edit tags, Send message without `messages.compose`, Version history without `audit_logs.view_self`, Share switch without `customers.email.share_conversation`) are hidden; inline fields and cards are static; `mailto:`/`tel:`/`https:`, Download, Preview/Copy URL, Filter, Search, and Load more remain active.
- **Partial-permission state**: Independent tabs and embedded sections (such as `RolesSection` under `customers.roles.manage`, or `Addresses` under `customers.activities.manage`) honor their own ACLs without being blocked by parent-record read-only state.
- **Empty / Loading / Error / Narrow viewport states**: Empty tabs omit Create CTAs when read-only; while `BackendChrome` hydrates (`!isReady`), tabs preserve deep links (`?tab=...`) before falling back; narrow viewports (`MobilePersonDetail`, responsive headers) keep clean wrapping.

## 📝 Edge Cases & Failure Scenarios

- **Async `BackendChrome` hydration & window-focus refresh**: Because `<CrudForm>` is NOT wrapped in `<DetailReadOnly>`, focus-triggered chrome refreshes never remount forms or discard dirty user input; before `isReady === true`, feature checks fail closed while tab fallback waits for `isAccessReady`.
- **Dynamic permission flip (`readOnly` toggling `false → true`)**: Per-component `useEffect` resets close any open inline editor, composer, or modal (`AppearanceDialog`, `ActivityDialog`, `AttachmentMetadataDialog`, `AttachmentDeleteDialog`, `AddressTiles` form) and defensive `if (effectiveReadOnly) return` guards block in-flight submit handlers.
- **Legacy vs canonical interaction mode**: Passing `canViewLegacyActivities={canViewNotes}` to `ActivitiesSection` suppresses legacy `/api/customers/activities` requests without changing `surfaceCanonicalFailure` error-handling semantics; `InlineActivityComposer` uses `useCanonicalInteractions={!canViewNotes}` for its `MiniWeekCalendar` fetches.
- **Stale `sectionAction` across tab switches**: Fixing `handleSectionActionChange` to accept `null` plus unmount cleanup in `AddressesSection`/`NotesSection`/`ActivitiesSection` prevents leftover Add buttons in `DetailTabRail`.

## 📝 Risks & Impact Review

- **High risk — shared UI blast radius (`packages/ui/src/backend/detail/`)**: Any defect in `DetailReadOnly` merging or prop defaults could hide edit controls for managers on unrelated screens (`sales`, `resources`, `staff`). **Mitigation**: Default `DetailReadOnlyContext` stays `false`, every new prop is optional with provider-less backward-compatible defaults, and Jest unit tests verify both editable positive controls and read-only negative assertions across every modified component.
- **Medium risk — partial-permission regressions in CRM tabs**: Over-gating independent sub-resources (`RolesSection`, `AddressesSection`, `NotesSection`, `ActivitiesSection`) would break mixed-role users. **Mitigation**: Keep `<CrudForm>` and independent tabs outside `<DetailReadOnly>` and verify both narrow view-only and partial-permission scenarios in Jest and Playwright tests.
- **Rollback**: Pure frontend/UI change with no schema or API migrations; revertible via git revert.

## 📋 Phasing

- **Phase 1 — Shared `@open-mercato/ui/backend/detail` `DetailReadOnly` contract**: Characterize existing shipped behavior, export `DetailReadOnly` from `detail/index.ts`, enforce `useDetailReadOnly()` + optional `readOnly` across all 16 detail components, fix `TagsSection` / `AddressEditor` / `NotesSection` / `ActivitiesSection` gaps, and verify with unit tests.
- **Phase 2 — CRM v2 & Deal detail page rollout**: Characterize and fix `formConfig.tsx`, headers & KPI bar, deal components, CRM detail tab sections, and the three detail pages (`companies-v2/[id]`, `people-v2/[id]`, `deals/[id]`); verify with unit tests.
- **Phase 3 — Integration verification & capability archive**: Add self-contained Playwright integration test (`TC-CRM-12690-v2-detail-readonly.spec.ts`) and archive the Delta into `.ai/specs/capabilities/backend-detail-readonly.md`.

## 📋 Implementation Plan

### Phase 1: Shared `@open-mercato/ui/backend/detail` Contract
1. **Characterize existing shared-UI behavior**: Add characterization assertions in `packages/ui/src/backend/detail/__tests__/DetailReadOnly.rollout.test.tsx` (pinning current unguarded `ActivitiesSection` and `AddressEditor` settings link behavior; `TagsSection.test.tsx:139` already pins current `!autoSave` disabled button behavior) and verify them green on unchanged code before modifying components.
2. **Export and harden `DetailReadOnly` + `InlineEditors` + `CustomDataSection` + `DetailFieldsSection`**: Export `DetailReadOnly`, `useDetailReadOnly`, `useEffectiveDetailReadOnly`, and `DetailReadOnlyProps` from `packages/ui/src/backend/detail/index.ts`; add optional `readOnly` prop, reset effects, and defensive handler guards.
3. **Wire `DetailReadOnly` across `NotesSection`, `TagsSection`, `AddressesSection`, `AddressTiles`, `AddressEditor`, and `AddressCustomFields`**: Merge `useDetailReadOnly()` with props, hide `!autoSave` Pencil button in `TagsSection`, gate `AddressEditor` settings link on `manageHref && !effectiveReadOnly` (with DS `border-destructive` fix), reset `AppearanceDialog` / forms on read-only flip, and add unmount cleanup on `AddressesSection` `onActionChange`.
4. **Wire `DetailReadOnly` across `AttachmentsSection`, `AttachmentMetadataDialog`, `AttachmentDeleteDialog`, `DocumentStructurePanel`, and shared `ActivitiesSection`**: Enforce read-only mode on all mutation surfaces, add full `readOnly` support + icon `aria-label`s to shared `ActivitiesSection`, and preserve read-only-safe controls.
5. **Update characterization tests and add full shared-UI unit coverage**: Update `TagsSection.test.tsx`, `AddressEditor.contact.test.tsx`, and `DetailReadOnly.rollout.test.tsx` to assert all new `MODIFIED` and `ADDED` scenarios (both editable positive controls and read-only context/prop negative assertions).

### Phase 2: CRM v2 & Deal Detail Pages
6. **Characterize existing CRM detail behavior**: Add characterization tests in `packages/core/src/modules/customers/components/detail/__tests__/DetailReadOnly.crm.test.tsx` pinning current unguarded `CompanyKpiBar`, `CompanyDetailHeader`, `DealDetailHeader`, `DealLinkedEntitiesTab`, and `PersonEmailShareControl` behavior on unchanged code.
7. **Fix `formConfig.tsx` and inline field controls**: Forward `disabled` and `canManageDictionaries` in `createCompanyFormFields` / `createCompanyEditFields`; hide Clear/Cancel buttons in `createRelationshipHealthField`, Reset button in `PersonDisplayNameInput`, and Clear button in `ParentCompanySelectField` when disabled/read-only; forward `disabled` in `createDisplayNameSection`; scope `<DetailReadOnly readOnly={Boolean(disabled)}>` around `RelationshipHealthLegacyAlert`.
8. **Fix CRM headers, KPI bar, and tab rails**: Update `CompanyKpiBar` (conditional `useDealStatusVocabulary` + `canViewActivities`), `CompanyDetailHeader` (`canSendMessage`, `canViewHistory`, `canManageSettings`, hide Delete/Save on `!canEdit`), `DealDetailHeader` (`canSendMessage`, `canViewHistory`, `canViewCompanies`), and `CompanyDetailTabs`/`PersonDetailTabs`/`DealDetailTabs` (`isAccessReady`).
9. **Fix Deal and CRM detail sub-components**: Update `DealLinkedEntitiesTab` (`readOnly` + `canViewItems`), `DealPeopleSection` (`customers.people.manage` + `useDetailReadOnly()`), `DealForm` (5 `fieldDisabled` fixes + `pipelines`/`stages`/`customFieldsManageMode`/`showManage` ACLs), `DealsSection` (`dictionaries.view`, `useDetailReadOnly()`, non-edit icon when `!canManage`), `ActivityLogTab` (optional `canManage`/`canViewInteractions`), `PersonEmailThreadsTab` + `PersonEmailShareControl` (`canShareConversation` preserving teammate badge), `EntityTagsDialog` (Labels ACLs), and `CompanyPeopleSection`/`AddressesSection`/`TagsSection`/`TasksSection`/`LinkedPeopleSection`/`PersonCompaniesSection` (`useDetailReadOnly()`).
10. **Update `companies-v2/[id]/page.tsx`, `people-v2/[id]/page.tsx`, and `deals/[id]/page.tsx`**: Wait on `isChromeReady`, wire all granular ACL flags and hidden tabs, fix `usePlannedActivities` / `ScheduleActivityDialog` / `ActivitiesSection` / `InlineActivityComposer` gating, remove hardcoded `'people'` tab bounce, and fix `handleSectionActionChange(null)`.
11. **Update CRM characterization tests and add full CRM unit coverage**: Update `DetailReadOnly.crm.test.tsx` and existing page tests to cover view-only, partial-permission, and record/field-level `_access` scenarios.

### Phase 3: Integration Tests & Archive
12. **Add self-contained Playwright integration test**: Create `packages/core/src/modules/customers/__integration__/TC-CRM-12690-v2-detail-readonly.spec.ts` testing isolated tenant view-only users across `companies-v2/[id]`, `people-v2/[id]`, and `deals/[id]` (asserting hidden edit/delete/message/history/add/manage controls, non-interactive Zone-1 fields, hidden ungranted tabs, zero `403` network responses, and admin positive control) with full fixture cleanup in `finally`.
13. **Archive the Delta**: Create `.ai/specs/capabilities/backend-detail-readonly.md` reflecting the implemented capability requirements and scenarios.

## Final Compliance Report

- **`packages/ui/AGENTS.md` & `packages/ui/src/backend/AGENTS.md`**: Uses existing `Button`/`IconButton` primitives (no raw `<button>`), preserves all `ComponentReplacementHandles` and UMES spot IDs, adds `aria-label` to touched icon-only buttons, replaces raw `border-red-500` with `border-destructive`, and introduces zero hard-coded user-facing strings.
- **`packages/core/src/modules/customers/AGENTS.md`**: Preserves all existing ACL IDs, CRUD routes, commands, optimistic locking (`updatedAt`), and `useGuardedMutation` call paths; adds zero cross-module ORM coupling.
- **`BACKWARD_COMPATIBILITY.md`**: All new props and `index.ts` exports are strictly additive; provider-less caller defaults remain backward-compatible.
- **Disjoint scope**: Touches only `.ai/specs/`, `packages/ui/src/backend/detail/`, and `packages/core/src/modules/customers/`; leaves `DataTable.tsx`, `PerspectiveSidebar.tsx`, `planner`, `staff`, `sales`, `i18n` files, and all `.github/CODEOWNERS` paths untouched.

## Changelog

| Date | Change |
| ---- | ------ |
| 2026-12-23 | Initial autonomous specification for issue #12690; revised after adversarial spec review to avoid wrapping `<CrudForm>` in `<DetailReadOnly>`, preserve independent `RolesSection` permissions, fix Delta characterization steps, add Frontend Architecture Contract, and align `AddressEditor`/`DealForm`/`PersonEmailShareControl`/`CompanyKpiBar` details. |
