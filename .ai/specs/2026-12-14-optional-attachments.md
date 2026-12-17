# Optional Attachments in the Empty starter

## TLDR

Fresh Empty scaffolds use the default Open Mercato logo. Enable `attachments` in `src/modules.ts` to customize organization branding, including logos hosted at external URLs.

## Overview

The [Empty starter spec](2026-04-02-empty-app-starter-presets.md) defines a minimal builder-ready baseline. Empty previously included Attachments to support branding uploads after [#5897](https://github.com/open-mercato/open-mercato/issues/5897). This also exposed the Media group and Attachments library in the minimal starter.

Removing the preset entry alone would reintroduce the dead upload control. Hiding the library through ACL would still load the module. The boundary is registration of the attachment capability and its consumers.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Rationale |
|---|---|---|---|
| Q1 | What should fresh Empty scaffolds do? | Omit Attachments. Existing applications keep their module selection until an operator changes it. | A narrower fresh scaffold satisfies the request and a single module entry restores the capability. |
| Q2 | What branding should work without Attachments? | Always show the default Open Mercato logo. Preserve stored settings and disable all customization. | One module switch controls the library, branding editor and logo display, including external logos. |

## Proposed solution

1. Gate organization branding on Attachments. Keep the branding page reachable by direct link so operators can see how to enable customization.
2. Remove Attachments from Empty. Add it explicitly to CRM, WMS and WMS Inventory in the same patch. CRM retains its current file-backed workflows and the WMS presets satisfy Catalog's declared dependency. Classic keeps its template selection. Preserve generator validation for hard dependencies such as Catalog, Documents, Forms and Data Exit.
3. Document application-level opt-in and opt-out through the existing module list and regeneration workflow. Installation of `@open-mercato/core` is independent of runtime registration.

## Architecture and UI/UX

| Surface | Attachments disabled | Attachments enabled |
|---|---|---|
| Backend navigation and library | Media is absent when Attachments was its only entry. Direct library navigation uses the existing missing-route behavior. | Existing library page and feature gates apply. |
| Directory organization branding | Hide the Settings entry. The direct page shows localized enablement guidance without a form, preview or upload controls. | Allow URL entry, file upload, preview, reset and aspect-ratio edits through the existing guarded flow. |
| Stored organization logos | Show the default logo. Do not fetch external or attachment-backed images. Keep both the URL and aspect-ratio setting in storage. | Show the stored logo again when its source is accessible. |

The [branding page](../../packages/core/src/modules/directory/backend/directory/branding/page.tsx) checks the generated module registry on the server. It passes `/api/attachments` as `uploadUrl` when enabled and `null` otherwise. The client uses this prop to select the editor or the informational message. Keep the existing page metadata.

When Attachments is disabled, [backend chrome](../../packages/core/src/modules/auth/lib/backendChrome.tsx) omits `/backend/directory/branding` from Settings and returns `brand: null` for every organization. The branding API checks availability independently of the page. Preserve authorization and tenant and organization scoping in both modes.

Keep the interactive editor behind the server wrapper. Verify the initial render and hydrated page in both configurations. Avoid client registry lookups, new providers and attachment probes.

## Data models, API contracts and compatibility

The fields and types of `/api/directory/organization-branding` stay the same. After resolving the current organization, disabled-mode GET returns `logoUrl: null` and `logoPreserveAspectRatio: false` regardless of stored values. PUT returns HTTP 403 for all edits, including external URLs, resets and aspect-ratio changes. Neither operation alters stored branding. Enabled mode retains the existing read and write behavior, mutation guards and optimistic locking. Attachment routes, workers, CLI and navigation register only when enabled.

Disabling Attachments also hides an existing external logo, even if its URL still works. Operators who need custom branding must keep Attachments enabled. Before opting out, check hard dependencies and drain attachment jobs. Remove the module entry, regenerate and redeploy web and workers together. Keep the database and file storage intact. No migration or purge is required. To restore customization, re-enable the module, regenerate and redeploy. Verify the original logo and aspect ratio under normal access permissions.

## Implementation plan

### Phase 1 — Prove Directory can run without Attachments

- Gate the editor, navigation, shell logo and branding API. Verify the module registry is initialized before the page wrapper reads availability.
- Audit the effective Empty app registry for unconditional attachment service resolution, entity metadata access, route usage, and global search/index contributors. Verify the setup-to-first-login path with Attachments absent. Use the existing optional-consumer conventions for any baseline coupling discovered. Keep attachment-heavy modules outside the Empty fence.
- Land the enabled and disabled branding coverage in the same change.

### Phase 2 — Change the fresh Empty scaffold

- Update [preset composition](../../packages/create-app/src/lib/starter-presets.ts) and [preset tests](../../packages/create-app/src/lib/apply-starter-preset.test.ts). Assert that Empty has zero Attachments entries and CRM, WMS and WMS Inventory each have exactly one. Verify Classic's module list remains intact. Run generation for each selection to catch missing or duplicate dependencies.
- Verify a fresh standalone Empty scaffold with the normal generator, package/build flow and isolated initialization. Document opt-in, opt-out and rollback. Extend the existing disabled-module and standalone smoke harnesses where applicable.

## Integration coverage

| Fixture/configuration | API and UI acceptance |
|---|---|
| Fresh Empty, Attachments absent | Initialize and sign in. Branding and `/api/auth/admin/nav` succeed. Media and the Attachments command/navigation entry are absent. Direct library navigation and attachment list, upload, file and image routes use missing-route handling, including for an administrator. Verify attachment module registrations and entities are absent from generated discovery. |
| Directory without Attachments | Verify Settings omits branding. Open the direct page and check for guidance, no editing controls and no attachment requests. Verify scoped GET returns a null URL and false aspect-ratio flag. Expect HTTP 403 for URL, reset and aspect-ratio writes. |
| Existing installation restarted without Attachments | Test an external URL and an attachment URL separately with aspect-ratio preservation enabled. Verify the default shell logo, no requests for either image and masked GET values. Re-enable Attachments and confirm the original URL and aspect ratio return without a new save. |
| Empty with Attachments explicitly re-enabled | Verify authorized access to Media, the library and branding. Save an external URL, edit aspect ratio, reset and upload a test image. Check the original file URL through GET and navigation. Verify access checks, organization switching and stale-version rejection. |
| CRM, WMS, WMS Inventory and Classic | Resolve and generate each module selection. Assert WMS variants retain Catalog and Attachments together and CRM's attachment route remains registered. Remove the mandatory peer in a negative generator fixture and expect the existing missing-dependency diagnostic. |

Create and clean up fixtures via APIs wherever available. Use a disposable standalone app and database to exercise absence and re-enable, avoiding demo data. Reuse the Directory logo aspect-ratio and organization branding tests for enabled-path regression coverage.

## Risks and impact review

| Severity | Failure | Mitigation | Residual risk |
|---|---|---|---|
| High | An Empty baseline module still resolves an attachment entity or service during setup. | Exercise actual standalone generation, initialization and first login with absent discovery. | Custom modules require a deployment-specific dependency audit. |
| Medium | A child preset loses a capability it inherited. | Explicit module entries and generator tests for every preset. | Custom presets derived from Empty must opt in explicitly if they use files. |
| Medium | Operators lose custom branding during opt-out, including external logos. | Document the default logo and preserve stored settings for rollback. | Customization requires re-enabling Attachments. |
| Medium | Mixed runtimes disagree on available routes or workers. | Drain jobs and deploy the same module selection across the app and worker processes. | Operators must schedule the switch across their deployment. |

## Final compliance report

- Composition uses existing module selection, generator validation and the server registry.
- Directory and organization shell changes reuse the existing UI and scoped write paths. Attachment access remains the responsibility of Attachments.
- No new APIs, storage providers, schemas, events, ACL features or migrations.
- Design verified by source inspection. Runtime and UI verification are acceptance gates for implementation.

## Changelog

- 2026-12-14 — Revised the branding decision in PR #12542. Disabling Attachments hides all custom logos and editing controls, masks GET values and rejects PUT with HTTP 403. Re-enabling restores access to saved settings.

- 2026-12-14 — Proposed optional Attachments for Empty and documented the Directory branding boundary.
