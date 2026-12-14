# Execution Plan — Optional Attachments in the Empty starter

Source doc: .ai/specs/2026-12-14-optional-attachments.md
Refs #12541

## Goal

Make `attachments` optional at the application module boundary so a fresh `create-mercato-app --preset empty` scaffold boots and runs without `attachments`, Directory organization branding supports URL-based logos cleanly when `attachments` is disabled (and suppresses stale internal attachment logo requests), and child presets (`crm`, `wms`, `wms-inventory`) explicitly include `attachments`.

## Scope

- `packages/core/src/modules/directory/`:
  - Export an `isInternalAttachmentLogoUrl` helper from `data/validators.ts` reusing `logoUrlField`'s internal attachment URL pattern.
  - Split `backend/directory/branding/page.tsx` into a server wrapper reading `isModuleEnabled('attachments')` and a client editor component (`components/OrganizationBrandingClient.tsx`) that hides upload controls and skips `/api/attachments` uploads when disabled, suppresses stale internal-logo `<img>` previews with localized guidance while preserving the stored `logoUrl` on aspect-ratio-only saves, and retains full upload behavior when enabled.
  - Add localized stale-logo guidance keys to `i18n/{en,pl,es,de,ko}.json`.
  - Add unit tests for the branding client component (enabled/disabled/stale internal logo) and helper.
- `packages/core/src/modules/auth/lib/backendChrome.tsx`:
  - Check `isModuleEnabled('attachments')` before exposing an attachment-backed organization `logoUrl` in `brand`, falling back to `brand = null` (standard shell mark) when `attachments` is disabled while leaving external URLs intact.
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

1.1 Export `isInternalAttachmentLogoUrl` from `directory/data/validators.ts` and gate attachment-backed organization logos in `auth/lib/backendChrome.tsx` with `isModuleEnabled('attachments')`, plus unit tests.
1.2 Split `directory/backend/directory/branding/page.tsx` into a server wrapper (`isModuleEnabled('attachments')`) and client component with disabled-mode URL-only UI, stale-logo fallback/guidance across all 5 locales, and unit tests.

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

### Phase 2: Update the Empty starter preset, docs, and standalone verification

- [x] 2.1 Remove attachments from Empty preset and add explicitly to CRM, WMS, and WMS Inventory — 9f7e7d673e
- [x] 2.2 Document opt-in/opt-out/rollback and verify standalone Empty scaffold — caf2e8f0fe
