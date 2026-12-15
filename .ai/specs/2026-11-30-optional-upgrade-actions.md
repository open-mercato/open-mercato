# Optional upgrade actions

The [runtime extraction spec](2026-11-30-optional-upgrade-actions-runtime.md) extends this initial banner extraction.

## TLDR

Ship the upgrade-action banner in an opt-in `@open-mercato/upgrade-actions` workspace package. Configs retains the deprecated HTTP entry point for a one-minor compatibility bridge. Existing API callers and completion records keep working during the bridge.

## Overview

[#2071](https://github.com/open-mercato/open-mercato/issues/2071) follows the redirect-loop fix in [#2057](https://github.com/open-mercato/open-mercato/issues/2057) and supports the module separation in [#10144](https://github.com/open-mercato/open-mercato/issues/10144).

## Problem Statement

Registering Configs currently registers the upgrade-action endpoint and the backoffice app wires the banner into AppShell. Apps that use only configuration and system status receive these surfaces by default. Installations using the feature need to retain the scoped actions and prior completion records.

## Resolved assumptions (autonomous defaults)

| Question | Decision | Rationale |
|---|---|---|
| Where is the optional module added? | The operator installs `@open-mercato/upgrade-actions` and adds `{ id: 'upgrade_actions', from: '@open-mercato/upgrade-actions' }` to the app's server module configuration. | Default app, template and starter module registries already support explicit module selection. |
| How do existing callers migrate? | Banner users register the optional module and keep their flag values. API callers continue using the same URL during the one-minor bridge. | The default app stops loading the banner while existing operational callers can migrate before the endpoint moves. |
| Who owns the catalog transition? | [#10438](https://github.com/open-mercato/open-mercato/issues/10438) continues to own the separate move to module manifests and the operator CLI. | The accepted [module-owned upgrade-actions spec](2026-11-23-module-owned-upgrade-actions.md) sets a distinct scope. |

## Proposed Solution

Move banner rendering into the optional package and register it in the existing AppShell layout slot. The banner evaluates the current Configs permission before making a request. Keep Configs as the sole route owner for the bridge release and mark both operations deprecated in OpenAPI. Both packages expose the same contract definitions. Move the route, schemas and locale ownership in a later minor after the deprecation window.

## Architecture

- Add a standalone workspace package with `upgrade_actions` metadata and a dependency on Configs for the existing scoped route and completion runner. It registers one layout widget on explicit module activation.
- Configs keeps `/api/configs/upgrade-actions` as the sole registered route during the bridge. The optional package exports the canonical request and response schemas without registering a duplicate route.
- Retain the current `configs.manage` permission, its role grants and the same per-request directory scope resolution. Configs uses this feature for other settings operations. Widget visibility and the server route each enforce the permission independently.
- Keep the existing application and Configs language keys available to legacy HTTP clients and the opt-in banner for the bridge release.
- Preserve the previous direct UI import through a deprecated compatibility component at the old path. It uses the optional module's named widget through a dedicated compatibility spot and has no runtime import of the package. Keep the existing optional `AppShell` input for source compatibility during this change. Explicit `false` still suppresses the layout widget.

## Frontend architecture contract

The app layout and generated module selection remain server-owned. The activated injection widget loads a compact client banner, reuses existing backend chrome, i18n and flash providers, and uses an ordinary shared button. Keep the server runner and request schemas out of the client import graph. A default app compiles without the package or a banner chunk. An opted-in app defers the widget through the existing injection loader and performs no banner fetch outside the permitted, enabled state.

## Data Models

`upgrade_action_runs` and the existing model, migrations, completion key and tenant/organization scope stay in place. Registration or removal runs no action or migration. Existing completion rows continue to prevent re-running completed actions when the package is enabled again.

## API Contracts

- `GET /api/configs/upgrade-actions` returns the existing version and first pending action for the current authorized scope.
- `POST /api/configs/upgrade-actions` accepts the existing `actionId` body and preserves the current status and translation behavior.
- During the bridge, Configs registers both operations whether or not the upgrade-actions package is enabled. With the server flag off, GET returns an empty action list and POST returns the existing disabled response.
- Keep `UPGRADE_ACTIONS_ENABLED` for the server and `NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED` for the client build. Keep the existing request opt-out header on the banner calls so losing the permission does not redirect the app shell.

## Migration & Backward Compatibility

The existing HTTP URL, methods, response format, permission, action identities and ledger remain available through Configs for at least one minor release. Both operations are deprecated in OpenAPI for this transition. The previous Configs schema exports remain usable with deprecation notices. Transfer sole route registration to the optional package at the same URL after the bridge and update its OpenAPI declarations. The endpoint becomes absent for apps without the package after that transfer.

Deployments using the banner install the package, register `upgrade_actions` with Configs and Directory enabled, and regenerate before rebuilding. The deprecated direct UI banner import continues to resolve during the bridge when the optional module is installed and enabled. An explicit `canManageUpgradeActions={false}` still suppresses the widget. API-only callers can enable the module ahead of the route transfer. Old builds and opted-in builds read the same completion history.

## Verification

| Case | Coverage |
|---|---|
| Default registration | Regenerate without the module and check that the optional package and widget are absent while the deprecated Configs route is present exactly once. |
| Opted-in registration | Generate with the optional package and check for the existing layout spot, without registering the route a second time. |
| Permissions | Retain existing visibility tests for unresolved chrome and missing Configs permission. Confirm route metadata requires Configs permission for GET and POST. |
| Apply and retry | Verify the banner renders the next pending action, submits once, shows feedback and refreshes; on failure it retains the action and can retry. Keep existing catalog and tenant/organization execution tests on the same runner. |
| Layout and accessibility | Walk the optional banner at desktop and narrow widths. Confirm keyboard focus reaches the button, loading prevents a duplicate submission, and absence leaves the standard shell. |

## Risks & Impact Review

| Failure | Level | Mitigation |
|---|---|---|
| Existing automation receives 404 after a future upgrade. | High | Keep the old route functional through the bridge release. Document the install, registration and regeneration steps ahead of the later transfer. |
| Default app accidentally imports the optional workspace. | Medium | Keep core and UI package manifests independent of the optional package and check the default generated registry. |
| Old roles lose operation access or cross tenant boundaries. | High | Retain the existing permission and scoped runner and verify absent and mismatched scope failure paths. |
| The opt-out header or loading guard regresses. | Medium | Verify both banner requests carry the existing header and test action success/error and repeated clicks. |

## Final Compliance Report

The design reuses the module registry, existing widget slot, RBAC feature, HTTP helper and scoped Configs runner. It adds no production third-party dependency or database changes. The banner now activates through explicit module registration. The default app retains the deprecated Configs route during the compatibility bridge. The subsequent route and locale transfer remain open in #2071.

## Changelog

- 2026-11-30 — Added the opt-in banner package and retained the HTTP endpoint for the one-minor compatibility bridge.
