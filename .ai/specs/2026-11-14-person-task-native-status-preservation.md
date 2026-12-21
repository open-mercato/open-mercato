# Preserve native task status on person profiles

## TLDR

Person profiles must display and preserve native task statuses when unified interactions are disabled. Renaming a canceled, in-progress or waiting task must not change its status to planned.

## Overview and problem

The merged task reader includes native interactions, but its compatibility projection exposed only a done boolean. The profile reconstructed every other status as planned, enabled canceled checkboxes and sent title edits through the binary todos adapter. The adapter correctly maps false to planned for its legacy contract; it cannot represent rich native status.

## Proposed solution and architecture

Keep the merged reader and its 403-only legacy fallback. Both readers declare `customers.interactions.view`. A principal with the historical `customers.view` grant can still use the todos adapter when the merged read returns 403 (#11192). Suppress the shared access-denied notice for the merged read probe while the fallback is pending. Add optional `todoStatus` to canonical task projections and its OpenAPI response schema. The profile retains that value, falling back to the existing boolean when older servers or legacy providers omit it.

For a canonical-source task whose current status is neither planned nor done, use the existing dictionary-backed interaction editor and existing `PUT /api/customers/interactions` endpoint. Map only supplied title/body/schedule/priority/custom fields and retain the loaded optimistic-lock version. Omit custom values that are empty both before and after submission, using the existing customer custom-value emptiness semantics, so an untouched unchecked default is not materialized. Retain explicit clears of previously populated fields. Existing adapter and external-provider planned/done writes keep their existing endpoint and boolean payload. Existing server permissions, mutation guards, command effects and tenant/organization scope remain authoritative.

## Data models and API contracts

No persistence or migration changes. `todoStatus?: string | null` is additive on the merged task response and existing exported row type. `todoIsDone` remains unchanged. No new write API, grant, command, event, module boundary or dependency is introduced.

## Migration & Backward Compatibility

Existing clients ignore the optional field. New clients fall back to the boolean for older responses. The binary todos adapter retains its request and response formats. Its GET method accepts `customers.view` as a deprecated, organization-scoped alternative through 0.12.x (`earliest-removal=0.13.0`). Before 0.13.0, migrate custom roles, user ACLs and API keys to `customers.interactions.view` where the principal should read CRM interactions. Canonical reads keep their declared guard. Rich native writes use the canonical endpoint and its existing management grant.

## Risks & Impact Review

| Failure | Mitigation | Residual risk |
| --- | --- | --- |
| Rich status reduced to planned | Exact status projection and canonical write; canceled/waiting/in_progress regression cases | Full browser and current-head CI remain required |
| Legacy role/provider regression | Keep existing default/provider endpoint, read fallback and payload tests | Existing authorization remains enforced |
| Stale task overwrite | Retain loaded version through scoped request headers | Missing legacy server versions retain established behavior |

## Integration coverage

`TC-CRM-090-task-profile-navigation.spec.ts` creates its own person and native tasks. For canceled/in_progress/waiting with unified mode off: assert merged GET status, canceled checkbox state, title-only dialog save through canonical PUT, whole-record preservation apart from title/version, reload persistence and screenshot. Existing navigation/reload cases cover both interaction modes. Hook/component/mapper regressions cover exact status, endpoint selection, old boolean/provider behavior and version forwarding.

The same spec uses tenant-bound actors in compatibility and unified modes. It checks that the declared interaction read grant admits both task readers and displays native and adapter tasks on the profile. A legacy reader can see the adapter task and receives 403 on canonical reads and writes. The spec also checks missing grants, wildcard access and sibling-organization isolation. API-key coverage exercises the same adapter and canonical read boundary.

## Final compliance report

Same customers module; additive response only; existing guards, scoped commands and version headers retained. No hand-edited generated output. Focused tests, generation, type checks and fresh hosted CI are recorded in the PR review; complex QA is a separate gate.

## Changelog

- 2026-11-14: Documented the compatibility-mode native status repair and exact regression coverage.

- 2026-11-14: Production whole-record QA exposed untouched checkbox-default persistence; preserve absent/empty custom values while retaining intentional clears.

- 2026-11-20: Added real dispatcher and browser coverage for the role-dependent task readers.

- 2026-12-09 — Declared `customers.interactions.view` on the todos reader and preserved scoped reads for `customers.view` through the deprecated GET-only bridge (#11192, `earliest-removal=0.13.0`).
