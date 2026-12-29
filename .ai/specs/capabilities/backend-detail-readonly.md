# Capability: Backend Detail Read-Only Pattern

- **Source:** `.ai/specs/2026-12-23-backend-ui-readonly-pattern.md` (Spec PR #14072, Issue #12690)
- **Status:** Implemented (Shared UI DetailReadOnly Rollout + CRM v2 & Deal Detail Pages + Unit & Playwright Coverage)

## Architecture Summary

1. **Shared Detail Context Contract (`@open-mercato/ui/backend/detail`)**:
   - `DetailReadOnly.tsx` (re-exported via `@open-mercato/ui/backend/detail` and subpath `@open-mercato/ui/backend/detail/DetailReadOnly`) exports `DetailReadOnly`, `DetailReadOnlyProps`, `useDetailReadOnly`, and `useEffectiveDetailReadOnly(readOnly?)`.
   - Monotonic read-only nesting: `effective = inherited || Boolean(readOnly)` — an inner `<DetailReadOnly readOnly={false}>` cannot re-enable writes inside a read-only ancestor.
2. **Consistent Shared Detail Component Rollout (`packages/ui/src/backend/detail/`)**:
   - All interactive detail primitives honor `useEffectiveDetailReadOnly(readOnly)`: `InlineTextEditor`, `InlineMultilineEditor`, `InlineSelectEditor`, `DetailFieldsSection`, `CustomDataSection`, `NotesSection`, `TagsSection`, `AddressesSection`, `AddressTiles`, `AddressEditor`, `AddressCustomFields`, `AttachmentsSection`, `AttachmentMetadataDialog`, `AttachmentAssignmentsEditor`, `AttachmentDeleteDialog`, `DocumentStructurePanel`, and `ActivitiesSection`.
   - When read-only (via prop or `DetailReadOnly` ancestor): write/add/edit/delete triggers are hidden, header `onActionChange(null)` clears actions, open editors/dialogs/popovers reset on `false -> true` transitions, handlers short-circuit defensively, and ungranted management/settings links and feature-check calls are suppressed while read-only capabilities (preview, download, copy, view-only navigation) remain usable.
3. **CRM v2 & Deal Detail Pages (`packages/core/src/modules/customers/`)**:
   - `companies-v2/[id]`, `people-v2/[id]`, and `deals/[id]` gate all header actions (`Save`, `Delete`, `Edit tags`, `Send message`, `Version history`), tabs, KPI fetches, dictionary/manage shortcuts, form dropdowns, email conversation sharing switch (preserving teammate badges), and legacy-activity vs canonical-interaction reads behind `isChromeReady` + per-capability ACLs and record access.
   - Zone-1 `<CrudForm>` instances on `companies-v2/[id]` and `people-v2/[id]` stay governed by `readOnly={!canEdit}` + `readOnlyDisplay="fields"` (not wrapped in `<DetailReadOnly>`), keeping `RolesSection` independently governed by `customers.roles.manage`.
4. **Verification**:
   - Shared UI unit tests (`packages/ui/src/backend/detail/__tests__/DetailReadOnly.rollout.test.tsx`), CRM unit tests (`DetailReadOnly.crm.test.tsx`, `CompanyDetailHeader.test.tsx`, `companies-v2/[id]/__tests__/page.test.tsx`), and self-contained Playwright E2E coverage (`TC-CRM-12690-v2-detail-readonly.spec.ts` alongside `TC-CRM-12690-detail-access.spec.ts`).
