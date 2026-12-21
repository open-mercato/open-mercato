---
pr: 10729
---

## `@open-mercato/ui` primitives read spacing, shape and control tokens from `globals.css`

Shared primitives (`Card`, `Dialog`, `Button`, `Input`, `Badge`, `CrudForm` and others) now take their padding, gaps, corner radius and field background from role utilities such as `p-card`, `p-dialog`, `space-y-field-stack`, `rounded-button`, `rounded-field` and `bg-control`. Tailwind builds those utilities from theme keys and CSS variables that live in the app-owned `src/app/globals.css`. A standalone app that upgrades the packages and keeps an older `globals.css` gets no CSS for them: cards and dialogs lose their padding, buttons and fields lose their radius and background, and form fields lose their vertical spacing.

Contributor action (required for standalone apps scaffolded before this release):

- Copy the new blocks from `packages/create-app/template/src/app/globals.css` into your `src/app/globals.css`, keeping your own overrides:
  - in `@theme inline`: `--color-control`, `--radius-button`, `--radius-field`, `--radius-card`, `--radius-badge`, `--spacing-field-label`, `--spacing-field-hint`, `--spacing-field-stack`, `--spacing-group`, `--spacing-control-x`, `--spacing-card`, `--spacing-panel`, `--spacing-dialog`, `--spacing-section`, `--spacing-page`, `--spacing-gutter` and `--container-form`;
  - in `:root`: the `--om-radius-*` and `--om-space-*` variables and `--control` (with its `.dark` value);
  - the `@media (min-width: 640px)` override of `--om-space-page` and `--om-space-gutter`, the `[data-density="compact"]` block and the `page-grid` utility.
- The `dark` custom variant changed to `(&:is(.dark *):not(:is(.light *)))` and the light tokens are now declared on `.light, :root`, so a light scope can sit inside a dark page. Copy both lines if you want that behavior.
- Brand overrides in `src/app/theme.css` keep working and need no change.

Default sizes also changed for every screen that uses the primitives: form fields stack 24 px apart (was 16), command menu items are at least 32 px tall, and the segmented control track is 36 px (was 32).
