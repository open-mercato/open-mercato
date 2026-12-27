# Execution Plan: Sidebar Section Title Search

## Goal

Include sidebar group/section titles when filtering navigation via `AppShell`'s search input so searching a section name (e.g., `WMS`) displays the matching section and its non-hidden items even when none of its items contain that text.

## Scope

- `packages/ui/src/backend/AppShell.tsx` — match displayed group name (`g.name`) in `renderSidebar` and translated section label (`sectionLabel`) in `renderSectionSidebar`, and force collapsed sections open while searching in `renderSectionSidebar`.
- `packages/ui/src/backend/__tests__/AppShell.test.tsx` — add regression unit tests covering main sidebar and section sidebar title matching.

### Non-goals

- Matching non-displayed fallback keys (`g.defaultName` / `item.defaultTitle`).
- Expanding non-matching nested `children` when a group or section title matches (keeps existing parent-item search behavior).
- Changing `SidebarCustomizationEditor.tsx` (static mock input) or desktop `renderSectionAside` (`hideSearch = true`).
- Adding new i18n keys or changing public props/contracts.

## Implementation Plan

### Phase 1: Sidebar filtering and regression tests

- **1.1** Update `renderSidebar` and `renderSectionSidebar` in `packages/ui/src/backend/AppShell.tsx` to match displayed group/section titles and auto-expand collapsed sections while searching in `renderSectionSidebar`.
- **1.2** Add unit tests in `packages/ui/src/backend/__tests__/AppShell.test.tsx` for main sidebar group-title search (case-insensitive, collapsed group, `hidden: true` exclusion, non-matching group preservation) and `renderSectionSidebar` translated `labelKey` search (including auto-expand).

### Phase 2: Validation

- **2.1** Run the repository validation gate and verify the fix passes without regressions.

## Risks

- Low blast radius: isolated to `AppShell.tsx` filter predicates and unit tests; no API, schema, or contract changes.
- Matching a section title shows all its non-hidden top-level items (even if one item also matches), while nested `children` stay filtered/collapsed unless a child matches.

## Progress
PR: #13034

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Sidebar filtering and regression tests

- [x] 1.1 Match displayed group and section titles in AppShell sidebar search — 8b5f9aa465c
- [x] 1.2 Add regression tests for sidebar section title search — 3f0d0a40679

### Phase 2: Validation

- [x] 2.1 Run validation gate — 75d773ad4c3
