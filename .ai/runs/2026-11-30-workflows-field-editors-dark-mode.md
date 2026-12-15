# Execution plan — workflows field editors dark mode

## Goal

Make the workflow visual editor's array/field editors (activities, form fields, mappings, conditions, sub-workflow selector) render correctly in dark mode by replacing hardcoded light-theme Tailwind colours with design-system tokens.

## Problem

In dark mode, clicking **Add Activity** in the visual editor's Edit Step dialog (`/backend/definitions/visual-editor`) renders the New Activity card as a white panel with dark inputs, and the field labels (light foreground) become nearly invisible on it. Cause: `components/fields/ActivityArrayEditor.tsx` (and sibling editors) use `bg-white`, `bg-gray-50`, `border-gray-200`, `text-gray-900/600/400`, `hover:bg-gray-100` — fixed light-theme colours that do not follow the theme — while the nested `Input`/`Select` primitives use DS tokens. This violates the DS rules in `AGENTS.md` / `.ai/ds-rules.md` (no hardcoded Tailwind shades, no `bg-white`).

## Scope

`packages/core/src/modules/workflows/components/fields/`:

- `ActivityArrayEditor.tsx`
- `FormFieldArrayEditor.tsx`
- `MappingArrayEditor.tsx`
- `BusinessRuleConditionsEditor.tsx`
- `StartPreConditionsEditor.tsx`
- `WorkflowSelectorField.tsx`

Token mapping: `bg-gray-50` → `bg-muted/50`, `bg-white` → `bg-card` (code chips → `bg-background`), `border-gray-200` → `border-border`, `border-gray-300` (checkboxes / dashed) → `border-input`, `text-gray-900/700` → `text-foreground`, `text-gray-600/400` → `text-muted-foreground`, `hover:bg-gray-100` → `hover:bg-muted`, `text-blue-600` → `text-primary`, `text-amber-600` (rule-not-found warning) → `text-status-warning-icon` / `text-status-warning-text`.

Regression guard: a unit test asserting no hardcoded light-theme colour classes remain in these editor files.

## Non-goals

- `frontend/checkout-demo/page.tsx` (public demo page, separate surface, many more occurrences) — not touched.
- No layout, behaviour, or i18n changes.

## Risks

- Light-mode appearance shifts slightly (token colours instead of gray-50/white). Visual-only; needs QA in both themes.

## Progress

PR: #11255

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Replace hardcoded colours with DS tokens

- [x] 1.1 Migrate the six field editors to DS tokens — 57b395dbd1
- [x] 1.2 Add regression test guarding against hardcoded light-theme colours — 023d0d39d4
