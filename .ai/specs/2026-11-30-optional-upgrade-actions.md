# Optional upgrade actions

## TLDR

Ship the upgrade-action banner and its HTTP entry point in an opt-in `@open-mercato/upgrade-actions` workspace package. An app with the module registered keeps the existing banner interaction, authorization, route and completion history.

## Overview

[#2071](https://github.com/open-mercato/open-mercato/issues/2071) follows the redirect-loop fix in [#2057](https://github.com/open-mercato/open-mercato/issues/2057) and supports the module separation in [#10144](https://github.com/open-mercato/open-mercato/issues/10144).

## Problem Statement

Registering Configs currently registers the upgrade-action endpoint and the backoffice app wires the banner into AppShell. Apps that use only configuration and system status receive these surfaces by default. Installations using the feature need to retain the scoped actions and prior completion records.

## Resolved assumptions (autonomous defaults)

| Question | Decision | Rationale |
|---|---|---|
| Where is the optional module added? | The operator installs `@open-mercato/upgrade-actions` and adds `{ id: 'upgrade_actions', from: '@open-mercato/upgrade-actions' }` to the app's server module configuration. | Default app, template and starter module registries already support explicit module selection. |
| What can an existing installation migrate before rebuilding? | Keep Configs installed, register the optional module and retain the existing flags. | The opted-in app preserves both HTTP methods at the existing URL and the old permission, catalog and ledger. |
| Who owns the catalog transition? | [#10438](https://github.com/open-mercato/open-mercato/issues/10438) continues to own the separate move to module manifests and the operator CLI. | The accepted [module-owned upgrade-actions spec](2026-11-23-module-owned-upgrade-actions.md) sets a distinct scope. |

## Proposed Solution

Move HTTP handling, its request and response definitions, and banner rendering into the optional package. Keep Configs as the old catalog and ledger compatibility provider while the module-owned catalog work proceeds. Preserve both flags. Register the banner through the existing AppShell layout injection slot and evaluate the current Configs permission before making any request.

## Architecture

- Add a regular standalone workspace package with `upgrade_actions` metadata and a dependency on Configs for the existing safe action runner. It registers one API route and one layout widget on explicit module activation.
- Set the API metadata path to `/configs/upgrade-actions`. The generated API registry prepends the unchanged `/api` mount. No new routing convention is required.
- Retain the current `configs.manage` permission, its role grants and the same per-request directory scope resolution. Configs uses this feature for other settings operations. Widget visibility and the server route each enforce the permission independently.
- Move the banner's generic language keys into the optional package. Keep the catalog's historical action-specific keys available for existing action declarations.
- Preserve the previous direct UI import through a deprecated compatibility component at the old path. It uses the optional module's named widget through a dedicated compatibility spot and has no runtime import of the package. Keep the existing optional `AppShell` input for source compatibility during this change.

## Frontend architecture contract

The app layout and generated module selection remain server-owned. The activated injection widget loads a compact client banner, reuses existing backend chrome, i18n and flash providers, and uses an ordinary shared button. Keep the server runner and request schemas out of the client import graph. A default app compiles without the package or a banner chunk. An opted-in app defers the widget through the existing injection loader and performs no banner fetch outside the permitted, enabled state.

## Data Models

`upgrade_action_runs` and the existing model, migrations, completion key and tenant/organization scope stay in place. Registration or removal runs no action or migration. Existing completion rows continue to prevent re-running completed actions when the package is enabled again.

## API Contracts

- `GET /api/configs/upgrade-actions` returns the existing version and first pending action for the current authorized scope.
- `POST /api/configs/upgrade-actions` accepts the existing `actionId` body and preserves the current status and translation behavior.
- With the module registered and the server flag off, GET returns an empty action list and POST returns the existing disabled response. With the module absent, the application does not register the route.
- Keep `UPGRADE_ACTIONS_ENABLED` for the server and `NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED` for the client build. Keep the existing request opt-out header on the banner calls so losing the permission does not redirect the app shell.

## Migration & Backward Compatibility

The existing HTTP URL, methods, body, response fields, permission, action identities and ledger remain available after opting in. Deployments calling the endpoint or using the banner must install the package, register `upgrade_actions` with Configs enabled and regenerate before rebuilding. Existing imports of the old public banner path continue to resolve during the one-minor bridge with the optional module installed and enabled. The AppShell prop is deprecated and downstream apps continue to type-check while moving to module registration. Old builds and new opted-in builds read the same completion history. The default build dropping the previously registered disabled endpoint is the expected activation change in #2071.

## Verification

| Case | Coverage |
|---|---|
| Default registration | Regenerate without the module and check that the emitted route and widget registries contain no upgrade-action references. |
| Opted-in registration | Generate with the optional package and check for the exact API path and existing layout spot. |
| Permissions | Retain existing visibility tests for unresolved chrome and missing Configs permission. Confirm route metadata requires Configs permission for GET and POST. |
| Apply and retry | Verify the banner renders the next pending action, submits once, shows feedback and refreshes; on failure it retains the action and can retry. Keep existing catalog and tenant/organization execution tests on the same runner. |
| Layout and accessibility | Walk the optional banner at desktop and narrow widths. Confirm keyboard focus reaches the button, loading prevents a duplicate submission, and absence leaves the standard shell. |

## Risks & Impact Review

| Failure | Level | Mitigation |
|---|---|---|
| Existing automation receives 404 after an upgrade. | High | Document the install, registration and regeneration steps in upgrade notes. Prove the old endpoint is present with the module active. |
| Default app accidentally imports the optional workspace. | Medium | Keep core and UI package manifests independent of the optional package and check the default generated registry. |
| Old roles lose operation access or cross tenant boundaries. | High | Retain the existing permission and scoped runner and verify absent and mismatched scope failure paths. |
| The opt-out header or loading guard regresses. | Medium | Verify both banner requests carry the existing header and test action success/error and repeated clicks. |

## Final Compliance Report

The design reuses the module registry, existing widget slot, RBAC feature, HTTP helper and scoped Configs runner. It adds no production third-party dependency or database changes. Package activation and the absent API route are the behavior changes. Implementation and acceptance evidence are tracked in the consolidated draft.

## Changelog

- 2026-11-30 — Added package boundary, explicit activation and upgrade compatibility.
