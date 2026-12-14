# Optional Attachments in the Empty starter

## TLDR

Make Attachments optional at the application module boundary. A fresh Empty scaffold boots without it, while Directory still supports logos by URL. An app can opt in by enabling the existing module in `src/modules.ts`.

## Overview

The [Empty starter spec](2026-04-02-empty-app-starter-presets.md) defines a minimal builder-ready baseline. The current preset adds `attachments` to `EMPTY_MODULES` to fix the branding upload failure reported in [#5897](https://github.com/open-mercato/open-mercato/issues/5897). The [Directory branding page](../../packages/core/src/modules/directory/backend/directory/branding/page.tsx) posts files to `/api/attachments` and stores the original file URL as the organization logo. Directory can already persist and render an external logo URL through its own branding API. The user-provided screenshot shows the Media group and Attachments library appearing in Empty.

Removing the preset entry alone would reintroduce the dead upload control. Hiding the library through ACL would still load the module. The boundary is registration of the attachment capability and its consumers.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Rationale |
|---|---|---|---|
| Q1 | What should fresh Empty scaffolds do? | Omit Attachments. Existing applications keep their module selection until an operator changes it. | A narrower fresh scaffold satisfies the request and a single module entry restores the capability. |
| Q2 | What branding should work without Attachments? | Keep URL-based branding and the standard shell fallback. Defer replacement storage and any tenant-level toggle. | Directory already owns the URL workflow. This avoids creating a second upload, storage and authorization path. |

## Proposed solution

1. Treat Directory's logo upload as an optional consumer of Attachments. Keep organization branding, external URL entry, clear/reset, aspect-ratio handling and preview available in both configurations.
2. Remove Attachments from Empty. Add it explicitly to CRM, WMS and WMS Inventory in the same patch. CRM retains its current file-backed workflows and the WMS presets satisfy Catalog's declared dependency. Classic keeps its template selection. Preserve generator validation for hard dependencies such as Catalog, Documents, Forms and Data Exit.
3. Document application-level opt-in and opt-out through the existing module list and regeneration workflow. Installation of `@open-mercato/core` is independent of runtime registration.

## Architecture and UI/UX

| Surface | Attachments disabled | Attachments enabled |
|---|---|---|
| Backend navigation and library | Media is absent when Attachments was its only entry. Direct library navigation uses the existing missing-route behavior. | Existing library page and feature gates apply. |
| Directory organization branding | URL input, preview, clear/reset and aspect ratio actions remain. Omit the file picker, drop target and upload instructions. Save makes zero attachment requests. | Keep the existing file picker, original-file URL and guarded upload/save flow. |
| Existing attachment-backed organization logo | Use the standard shell mark and avoid requesting the stale image in the editor and shell. Preserve the stored value. Show localized guidance to replace it with an external URL or clear it. | A stored URL becomes usable again when the original storage and ACLs are available. |

Resolve availability on the server from the generated enabled-module registry using `isModuleEnabled`. Follow the [customers calendar page](../../packages/core/src/modules/customers/backend/calendar/page.tsx) server-to-client prop pattern. Keep Directory route metadata in place. Pass a boolean to the existing interactive form, which owns selected files, preview and guarded writes. Use the same server-side availability check in [backend chrome](../../packages/core/src/modules/auth/lib/backendChrome.tsx) before exposing an attachment-backed organization logo. Reuse Directory's existing internal-logo URL syntax to identify the supported relative file and image paths, including query strings.

Treat a saved internal logo as persisted form data even when its preview is unavailable. An aspect-ratio-only edit submits the existing URL under the current API contract. A user can still explicitly replace or clear the URL. Directory must not depend on attachment entities, services, ACLs or an upload probe for this branch. Leave authorization, tenant and organization scope, optimistic locking and mutation guards in their current paths.

The branding editor is the only client boundary introduced by the server wrapper and is the existing interactive code moved behind it. Retain the current UI components and layout. Avoid browser registry lookups, new providers, dependencies, data fetches or pre-hydration probes. Verify that controls render correctly on first load and remain interactive after hydration in both configurations. Compare route client chunks and the branding request trace with the current app before the implementation PR merges. Expect no new client dependency or network round trip.

## Data models, API contracts and compatibility

Existing organization fields, attachments storage, ACL keys, events, API shapes and module metadata contracts remain compatible. `GET` and `PUT /api/directory/organization-branding` continue using the same response and input shapes, including for previously stored internal URLs. The attachment module's API routes, workers, CLI, media navigation and discovery contributions are registered only when enabled. Scoped attachment routes keep their normal access checks when enabled. The absent-module configuration provides no file read or upload route.

There is no data migration or purge. To disable in an existing compatible app, first review hard module dependencies and attachment-backed organization logos. Replace logo URLs or accept the fallback during the disabled period. Remove the module entry, regenerate and redeploy from a consistent configuration for web and workers. Stop or drain attachment jobs before changing the deployment. Retain attachment tables, file storage and pending job data for rollback. To restore, re-add the module, run the usual deployment workflow for that app, preserve storage configuration and verify the previously linked file under normal permissions. Where attachment consumers are enabled, generation must continue to reject incompatible selections when they declare a hard dependency. Standalone app docs should describe both opt-in and rollback.

## Implementation plan

### Phase 1 — Prove Directory can run without Attachments

- Add the server-side availability prop, guard the upload UI and save branch, and handle stale attachment-backed logo previews in Directory and backend chrome. Verify generator registration has initialized before the page wrapper reads availability.
- Audit the effective Empty app registry for unconditional attachment service resolution, entity metadata access, route usage, and global search/index contributors. Verify the setup-to-first-login path with Attachments absent. Use the existing optional-consumer conventions for any baseline coupling discovered. Keep attachment-heavy modules outside the Empty fence.
- Land the enabled and disabled branding coverage in the same change.

### Phase 2 — Change the fresh Empty scaffold

- Update [preset composition](../../packages/create-app/src/lib/starter-presets.ts) and [preset tests](../../packages/create-app/src/__tests__/apply-starter-preset.test.ts). Assert that Empty has zero Attachments entries and CRM, WMS and WMS Inventory each have exactly one. Verify Classic's module list remains intact. Run generation for each selection to catch missing or duplicate dependencies.
- Verify a fresh standalone Empty scaffold with the normal generator, package/build flow and isolated initialization. Document opt-in, opt-out and rollback. Extend the existing disabled-module and standalone smoke harnesses where applicable.

## Integration coverage

| Fixture/configuration | API and UI acceptance |
|---|---|
| Fresh Empty, Attachments absent | Initialize and sign in. Branding and `/api/auth/admin/nav` succeed. Media and the Attachments command/navigation entry are absent. Direct library navigation and attachment list, upload, file and image routes use missing-route handling, including for an administrator. Verify attachment module registrations and entities are absent from generated discovery. |
| Directory without Attachments | Create a scoped organization fixture. Read branding, save an external URL, verify preview and shell logo, then clear it. Assert the form sends no attachment requests and scoped authorization and stale-version rejection still work. |
| Existing installation with a stored attachment logo, restarted without Attachments | Seed the logo in an isolated enabled fixture. Check that branding GET preserves the value, the shell and editor make no request for it, an aspect-ratio-only edit preserves it, and replacing or clearing it works. Restore module registration and check an untouched logo resolves under its original authorization. |
| Empty with Attachments explicitly re-enabled | Verify Media and the library load for an authorized user. Upload a test image in branding, assert a resulting original file URL through branding GET and navigation, read it as permitted, and verify guarded failure for a user without the required access. |
| CRM, WMS, WMS Inventory and Classic | Resolve and generate each module selection. Assert WMS variants retain Catalog and Attachments together and CRM's attachment route remains registered. Remove the mandatory peer in a negative generator fixture and expect the existing missing-dependency diagnostic. |

Create and clean up fixtures via APIs wherever available. Use a disposable standalone app and database to exercise absence and re-enable, avoiding demo data. Reuse the Directory logo aspect-ratio and organization branding tests for enabled-path regression coverage.

## Risks and impact review

| Severity | Failure | Mitigation | Residual risk |
|---|---|---|---|
| High | An Empty baseline module still resolves an attachment entity or service during setup. | Exercise actual standalone generation, initialization and first login with absent discovery. | Custom modules require a deployment-specific dependency audit. |
| Medium | A child preset loses a capability it inherited. | Explicit module entries and generator tests for every preset. | Custom presets derived from Empty must opt in explicitly if they use files. |
| Medium | Existing logos lose their backing route during opt-out. | Keep the stored URL, suppress stale image requests, and document replacement and rollback. | A default shell mark is visible until the operator changes the logo or restores the module. |
| Medium | Mixed runtimes disagree on available routes or workers. | Drain jobs and deploy the same module selection across the app and worker processes. | Operators must schedule the switch across their deployment. |

## Final compliance report

- Composition uses existing module selection, generator validation and the server registry.
- Directory and organization shell changes reuse the existing UI and scoped write paths. Attachment access remains the responsibility of Attachments.
- No new APIs, storage providers, schemas, events, ACL features or migrations.
- Design verified by source inspection. Runtime and UI verification are acceptance gates for implementation.

## Changelog

- 2026-12-14 — Proposed optional Attachments for Empty and documented the Directory branding boundary.
