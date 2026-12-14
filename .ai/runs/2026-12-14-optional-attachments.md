# Execution Plan — Optional Attachments in the Empty starter

Source doc: .ai/specs/2026-12-14-optional-attachments.md
Refs #12541

## Goal

Fresh Empty scaffolds omit `attachments`. Without it, every organization uses the default Open Mercato logo, including organizations with saved external URLs. Re-enabling the module restores customization and access to saved settings. CRM, WMS and WMS Inventory explicitly include Attachments.

## Scope

- `packages/core/src/modules/directory/`:
  - Export an `isInternalAttachmentLogoUrl` helper from `data/validators.ts` reusing `logoUrlField`'s internal attachment URL pattern.
  - Pass the upload URL from the server page only when Attachments is enabled. Otherwise show localized guidance without an editor, preview or upload controls.
  - Localize the enablement message in `i18n/{en,pl,es,de,ko}.json`.
  - Test both modes of the page, client and branding API. When disabled, GET returns `logoUrl: null` and `logoPreserveAspectRatio: false`. PUT returns HTTP 403 even for external URLs, resets and aspect-ratio edits. Preserve stored values for re-enablement.
- `packages/core/src/modules/auth/lib/backendChrome.tsx`:
  - Hide the branding Settings entry and return `brand: null` when Attachments is disabled. Skip requests for both external and attachment-backed logos.
  - Add unit tests in `packages/core/src/modules/auth/lib/__tests__/`.
- `packages/create-app/`:
  - Remove `attachments` from `EMPTY_MODULES` and add `{ id: 'attachments', from: CORE }` explicitly to `crm`, `wms`, and `wms-inventory` in `src/lib/starter-presets.ts`.
  - Update `src/lib/apply-starter-preset.test.ts` for the 12-module Empty list, explicit single `attachments` entry in `crm`/`wms`/`wms-inventory`, intact `classic` template, and updated attachment-uploader drift guard.
- `apps/docs/docs/customization/standalone-app.mdx`:
  - Document optional Attachments opt-in, opt-out, and rollback for standalone apps.

## Non-goals

- No new APIs, DB migrations, ACL features, storage providers, or tenant toggles.
- No changes to `classic` preset module selection or existing apps' `src/modules.ts`.

## Implementation Plan

### Phase 1: Prove Directory and Backend Chrome can run without Attachments

1.1 Verify the default shell logo and hidden branding navigation for both kinds of saved URL when Attachments is disabled.
1.2 Verify the direct branding page displays guidance only, GET masks saved branding and PUT rejects edits. Re-enable Attachments and verify the saved logo, aspect ratio and guarded editing flow.

### Phase 2: Update the Empty starter preset, docs, and standalone verification

2.1 Update `packages/create-app/src/lib/starter-presets.ts` and `packages/create-app/src/lib/apply-starter-preset.test.ts` (remove `attachments` from `empty`, add explicitly to `crm`/`wms`/`wms-inventory`, verify dependency resolution).
2.2 Document optional Attachments opt-in/opt-out/rollback in `apps/docs/docs/customization/standalone-app.mdx` and verify standalone `create-mercato-app --preset empty` build, init, and browser QA.

## Risks

- `isModuleEnabled` depends on `bootstrap()` having registered modules before server render; verified that `backend/[...slug]/page.tsx` invokes `bootstrap()` at module top level.
- Any baseline Empty module referencing `attachments` could fail setup; source audit shows only `directory/branding`, `backendChrome`, and inert metadata/conditional maps reference it — live standalone `empty` boot will confirm.

## Progress

PR: #12542

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Prove Directory and Backend Chrome can run without Attachments

- [x] 1.1 Gate attachment-backed logos in backendChrome and export URL helper — 055efdd616
- [x] 1.2 Split Directory branding page into server/client with disabled-mode fallback and i18n — b934c54449
- [x] 1.3 Extend the default-logo policy to external URLs, hide customization and guard branding reads and writes — 5f7f9746eb

### Phase 2: Update the Empty starter preset, docs, and standalone verification

- [x] 2.1 Remove attachments from Empty preset and add explicitly to CRM, WMS, and WMS Inventory — 9f7e7d673e
- [x] 2.2 Document opt-in/opt-out/rollback and verify standalone Empty scaffold — caf2e8f0fe
