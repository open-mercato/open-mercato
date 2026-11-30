# Execution plan: resources dictionary-backed controls when dictionaries is disabled (#9396)

## Goal

With the `dictionaries` module disabled, the resources backend pages stop calling `/api/dictionaries` and hide or disable the dictionary-backed controls instead of showing empty selects and load errors. Enabled behavior stays identical.

## Scope

- `packages/core/src/modules/resources/components/ResourceCrudForm.tsx` — capacity-unit lookup gated by `useModuleEnabled('dictionaries')`; field hidden when disabled, rendered empty (no request, no "not configured" message) while unknown.
- `packages/core/src/modules/resources/components/detail/` — new `useResourceActivityTypes` hook wrapping the activity-type load/create helpers; disabled → `DictionaryOptionsUnavailableError` (select disabled with a message, no request, no inline create, no manage link); unknown → no request, empty options, reload once known.
- `packages/core/src/modules/resources/backend/resources/resources/[id]/page.tsx` — use the hook.
- `packages/ui/src/backend/detail/ActivitiesSection.tsx` — additive optional `showManageLink` prop threaded to `DictionaryEntrySelect` (default `true`).
- i18n keys for the unavailable message.
- Address types: no resources UI control consumes `resources.address-types` (seeded server-side only, already gated in `setup.ts`/`cli.ts`), so nothing to change.

## Non-goals

- Allowing free-text activity types when dictionaries is disabled (product decision).
- Clearing a capacity unit stored before the module was disabled.

## Implementation Plan

### Phase 1: Gate dictionary requests and controls

1.1 Gate the capacity-unit lookup and field in `ResourceCrudForm`.
1.2 Extract `useResourceActivityTypes` and gate activity-type load/create; thread `showManageLink` through `ActivitiesSection`.
1.3 Unit tests for enabled / disabled / unknown and i18n keys.

## Risks

- `useModuleEnabled` returns `null` before backend chrome loads; the unknown state must not fire requests nor flash a misleading message.

## Progress

PR: #11300

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Gate dictionary requests and controls

- [x] 1.1 Gate the capacity-unit lookup and field in ResourceCrudForm — 101f8709e3
- [x] 1.2 Extract useResourceActivityTypes and gate activity-type load/create — 101f8709e3
- [x] 1.3 Unit tests for enabled / disabled / unknown and i18n keys — 101f8709e3
