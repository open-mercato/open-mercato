# Execution plan: advanced filters load options for dictionary custom fields (#13042)

## Goal

The DataTable Advanced filters value picker lists dictionary entries (and other `optionsUrl`-backed options) for custom fields of kind `dictionary`, `currency`, and `relation`.

## Scope

- `packages/ui/src/backend/utils/customFieldFilters.ts` — extract the existing `optionsUrl` → `loadOptions` logic into one exported helper and reuse it in `buildFilterDefsFromCustomFields` and `buildAdvancedFilterFieldsFromCustomFields`.
- `packages/ui/src/backend/utils/useAutoDiscoveredFields.ts` — set `field.loadOptions` from the same helper for select-type custom fields.
- `packages/ui/src/backend/filters/AdvancedFilterBuilder.tsx` — the select value picker rendered only static `options` and ignored `loadOptions`; load them once per rule and merge after static options.
- Unit tests for all three.

## Non-goals

- Changing the definitions API, dictionary entries API, or the AdvancedFilterBuilder UI.
- Changing how forms load options (`customFieldForms.ts`).

## Implementation Plan

### Phase 1: Load remote options in advanced filter fields

- 1.1 Extract `buildCustomFieldOptionsLoader` in `customFieldFilters.ts` and use it in both builders and `useAutoDiscoveredFields`, with unit tests.
- 1.2 Make the AdvancedFilterBuilder select picker load options from `loadOptions`, with unit tests.

## Risks

- Low: additive `loadOptions` on fields that previously had none; static `options` stay first and are never replaced.
- Columns that already set both `filterOptions` and `filterLoadOptions` (customers owner filter) now also fetch once when a rule targets them; results are de-duplicated by value.

## Progress

PR: #13294

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Load remote options in advanced filter fields

- [x] 1.1 Extract shared options loader and wire it into advanced filter fields — 8548c92220
- [x] 1.2 Load select options from loadOptions in AdvancedFilterBuilder — 3e49fa9c5c
