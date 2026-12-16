# Execution Plan: UI, Accessibility, CSP & Frontend i18n Fixes Batch (15 PRs)

## Goal

Consolidate 15 verified, still-relevant open UI, accessibility (a11y), Content Security Policy (CSP), and frontend i18n bug-fix PRs into a single clean, conflict-free PR against `main`, preserving full original author credits, resolving all cross-PR and `main` conflicts, passing the full validation gate, CI, automated code review (`om-auto-review-pr` with autofix), and automated live browser QA (`om-auto-qa-pr`), and then closing the 15 superseded PRs.

## Scope

- **Phase 1 — DataTable & CrudForm Fixes (4 PRs):**
  - `#12774` (`@Mllkmoha`, closes `#12754`): hide all DataTable columns in one click
  - `#11749` (`@Hejnas`): keep the DataTable column-resize grip sharp at fractional zoom
  - `#11477` (`@pcbeingused33`, closes `#11415`): honour numeric `meta.maxWidth` in DataTable columns
  - `#10872` (`@pat-lewczuk`, closes `#9457`): ask before the browser Back button leaves a dirty CrudForm
- **Phase 2 — UI Primitives, Inputs & CSP Hardening (7 PRs):**
  - `#12591` (`@tadatrolai`, closes `#12560`): keep picked TagsInput labels across async suggestion reloads
  - `#12495` (`@wladku`): name the LookupSelect selection button by its content, not "Change"
  - `#12494` (`@wladku`): give the Tag brand variant a text color that meets 4.5:1
  - `#12492` (`@wladku`): forward HTML props in TabsList, TabsTrigger and TabsContent
  - `#11530` (`@wladku`): give the Select viewport stylesheet the CSP nonce
  - `#11775` (`@pcbeingused33`, closes `#11761`): stop zod's eval probe from tripping the production CSP
  - `#11535` (`@oskarwoj`, closes `#11411`): capitalize AI tool-call captions at Unicode word starts
- **Phase 3 — A11y, Frontend i18n & Dark Mode Fixes (4 PRs):**
  - `#11623` (`@lchrusciel`): name list filters and search inputs by their label
  - `#12511` (`@pidubiel`, closes `#12434`): label the upload dialog remove-file button
  - `#12684` (`@radoslawbilke`, closes `#11874`): translate custom entity records row menu and delete flow
  - `#12720` (`@AHKSammich`, closes `#12045`): keep the selected scale value visible in dark mode

### Non-goals

- Design-system governance files (`.ai/ds-rules.md`, `.ai/ui-components.md`, `globals.css`, etc.) — explicitly excluded (`#11645` excluded).
- Database schema changes or new migrations.

## Risks

- Three PRs (`#12774`, `#11749`, `#11477`) touch `packages/ui/src/backend/DataTable.tsx` — reconcile cleanly and run all `DataTable` tests.
- `#11775` and `#11623` touch `apps/mercato` and `packages/create-app/template` — verify parity with `yarn template:sync`.
- `#12511` includes an unrelated `packages/core/src/modules/auth/__tests__/login-service-unavailable.test.tsx` hunk — verify whether needed on `main` and keep changes minimal.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: DataTable & CrudForm Fixes

- [ ] 1.1 Integrate #12774, #11749, and #11477 (DataTable hide-all columns, sharp resize grip, numeric meta.maxWidth)
- [ ] 1.2 Integrate #10872 (dirty CrudForm browser Back button guard + Playwright spec)

### Phase 2: UI Primitives, Inputs & CSP Hardening

- [ ] 2.1 Integrate #12591, #12495, #12494, #12492, and #11535 (TagsInput, LookupSelect, Tag contrast, Tabs HTML props, AI tool-call capitalization)
- [ ] 2.2 Integrate #11530 and #11775 (Select viewport CSP nonce and Zod eval CSP fix + template sync)

### Phase 3: A11y, Frontend i18n & Dark Mode Fixes

- [ ] 3.1 Integrate #11623 (list filters and search input accessible names + app/template i18n)
- [ ] 3.2 Integrate #12511, #12684, and #12720 (attachments remove-file a11y, custom entity records i18n, forms scale dark mode)

### Phase 4: Validation, Review, QA & CI

- [ ] 4.1 Run full validation gate, code review rounds with autofix, and live browser QA
- [ ] 4.2 Resolve CI, publish PR, and close the 15 superseded PRs
