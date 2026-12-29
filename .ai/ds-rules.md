# Design System Rules

> Referenced from root `AGENTS.md`. Also see `packages/ui/AGENTS.md` for component-level usage (Avatar, Tag, Kbd, Button, CrudForm, DataTable, etc.).

## Colors
- NEVER use hardcoded Tailwind colors for status semantics (`text-red-*`, `bg-green-*`, `text-emerald-*`, `bg-blue-*`, `text-amber-*`, etc.)
- NEVER use hardcoded hex/rgb values in className — always use semantic tokens
- All semantic tokens have dedicated dark mode values — NO `dark:` overrides needed

Decision tree — ask "what color do I need?":

| Question | Answer | Token |
|----------|--------|-------|
| Is it a status indicator (error/success/warning/info/neutral)? | Yes → | `{property}-status-{status}-{role}` (e.g. `text-status-error-text`, `bg-status-success-bg`, `border-status-warning-border`) |
| Is it a destructive action (delete/remove/discard trigger or its icon)? | Yes → | `text-destructive`, `bg-destructive` — NOT for error copy, see the row above |
| Is it the confirm button inside a confirmation dialog? | Yes → | `Button variant="destructive-solid"` (the only filled-red control) |
| Is it primary text? | Yes → | `text-foreground` |
| Is it secondary/placeholder text? | Yes → | `text-muted-foreground` |
| Is it a primary action (button, link)? | Yes → | `bg-primary`, `text-primary-foreground` |
| Is it a subtle background (hover, accent)? | Yes → | `bg-secondary`, `bg-accent`, `bg-muted` |
| Is it a border? | Yes → | `border-border`, `border-input` |
| Is it a focus ring? | Yes → | `ring-ring` |
| Is it a card/popover surface? | Yes → | `bg-card`, `bg-popover` |
| Is it a control surface (input, select, outline button, checkbox)? | Yes → | `bg-control` — never `bg-background`, which makes the control take the page colour |
| Is it a chart/data visualization? | Yes → | `chart-blue`, `chart-emerald`, `chart-amber`, etc. |
| Is it brand accent? | Yes → | `brand-violet` |

Status token structure: `{property}-status-{status}-{role}` where status = `error`|`success`|`warning`|`info`|`neutral`|`pink` and role = `bg`|`text`|`border`|`icon`.

`pink` is a **categorical accent**, not a semantic state: use it for stage/category chips (e.g. pipeline stage badges, Tag variants) where a sixth distinct hue is needed. NEVER map an entity's success/failure state to `pink` — semantic outcomes stay on `error`/`success`/`warning`/`info`/`neutral`.

## Canvas vs surfaces (light mode)

The backend page canvas is a light grey (`bg-canvas`, token `--canvas`) and content sits on white surfaces (`bg-card`, `bg-popover`); the sidebar stays white (`bg-sidebar`) and its active or hovered item takes a light grey tint (`--sidebar-accent`). `bg-background` stays white and is the right choice **inside** a surface (inputs, sticky table headers, dialog bodies). Rules:

- Page-level wrappers and the app shell content column use `bg-canvas`. The top bar and page toolbars docked under it are white (`bg-background/95`, frosted) with a full-width bottom border; a page toolbar renders into the app shell subheader slot (`APP_SHELL_SUBHEADER_SLOT_ID`) so its border runs edge to edge, and it is never taller than the top bar.
- Cards, tables, forms and any block that groups content use `bg-card` with `border-border` or `shadow-xs`; never place `bg-muted/*` blocks directly on the canvas (they disappear).
- Inside a white surface, secondary rows and tiles use `bg-muted` / `bg-muted/50`.
- Dark mode keeps `--canvas` equal to `--background`; do not add `dark:` overrides for this.

## Brand Colors

Brand colors express identity and are **separate from semantic tokens**. Semantic tokens drive 99% of the UI — brand colors are reserved for brand moments.

| Token | Hex |
|-------|-----|
| Brand Lime | `#B4F372` |
| Brand Yellow | `#EEFB63` |
| Brand Violet | `#BC9AFF` |
| Brand Black | `#0C0C0C` |
| Brand Gray 700 | `#434343` |
| Brand Gray 500 | `#B6B6B6` |
| Brand Gray 100 | `#E7E7E7` |
| Brand White | `#FFFFFF` |

Brand colors do NOT flip in dark mode.

#### When to use brand colors

| Use case | Token |
|----------|-------|
| **AI / intelligence touchpoints** (buttons, dots, chips marking AI features) | `brand-violet` |
| **Custom views / perspectives pills** (user-created views saved by user) | `brand-violet` (10% bg, 30% border, 100% text) |
| **Floating feedback / onboarding widgets** | Full gradient (`#B4F372 → #EEFB63 → #BC9AFF`) |
| **Hero sections on marketing / landing pages** | Full gradient OR Brand Lime as standalone hero bg |
| **Loading / progress for AI operations** | `brand-violet` or gradient stroke |
| **Splash / onboarding / success celebration moments** | Full gradient |

Decision tree — ask "is this a brand moment?":

| Question | Answer | Token |
|----------|--------|-------|
| Is it flagging AI functionality or AI-generated content? | Yes → | `brand-violet` |
| Is it a user-saved view / perspective / custom entity pill? | Yes → | `brand-violet` (10% bg, 30% border, 100% text) |
| Is it a landing page hero, marketing banner, or splash screen? | Yes → | Full gradient `from-[#B4F372] via-[#EEFB63] to-[#BC9AFF]` |
| Is it a floating CTA widget (feedback, onboarding invite, celebration)? | Yes → | Full gradient |
| Is it a standard UI element in the backend admin (button, input, card, table)? | **No brand** → | Use semantic tokens |
| Is it a status indicator (error/success/warning/info)? | **No brand** → | Use status tokens |

```tsx
// Brand violet — semantic CSS token
<div className="text-brand-violet" />
<div className="bg-brand-violet/10 border-brand-violet/30 text-brand-violet" />

// Brand gradient — inline style (floating widgets and hero sections only)
<div style={{ background: 'linear-gradient(135deg, #B4F372 0%, #EEFB63 50%, #BC9AFF 100%)' }} />
```

#### Selection accent (`accent-indigo`)

Selection is not a brand moment. Everything that says "this one is chosen / active" uses `accent-indigo` (`#6366f1`, `#818cf8` dark), the token `Checkbox`, `Radio`, `Switch`, `Slider`, `Stepper` and the underline `Tabs` already share. `brand-violet` (`#BC9AFF`) is AI-only and reads at about 1.9:1 on white, so it MUST NOT mark a selected row, card or summary.

| Surface | Classes |
|---------|---------|
| Selected row / card / summary (e.g. `LookupSelect` option, selected-value bar) | `border-accent-indigo bg-accent-indigo/5`, `Check` icon `text-accent-indigo`, label text `text-foreground` (never the accent itself for small text) |
| Ghost / text action sitting ON an `accent-indigo`-tinted surface (Change, Clear, More trigger, tab triggers) | `hover:bg-accent-indigo/10 hover:text-accent-indigo` — the default grey ghost hover (`bg-accent` / `bg-muted`) fights the tint and reads as a different component |
| Active tab / step / segment | `bg-accent-indigo text-accent-indigo-foreground` or the underline in `accent-indigo` |

```tsx
// Selected summary bar with its actions
<div className="rounded-lg border border-accent-indigo bg-accent-indigo/5">
  <Check className="size-4 text-accent-indigo" />
  <Button variant="ghost" size="sm" className="hover:bg-accent-indigo/10 hover:text-accent-indigo">Change</Button>
</div>
```

## Chart Colors

Data visualization uses the dedicated `--chart-*` palette — never status tokens, and status semantics never come from chart colors.

| Token | Purpose |
|-------|---------|
| `chart-blue`, `chart-emerald`, `chart-amber`, `chart-rose`, `chart-violet`, `chart-cyan`, `chart-indigo`, `chart-pink`, `chart-teal`, `chart-orange` | Named series colors — pick in this order for multi-series charts so palettes stay consistent across dashboards |
| `chart-1` … `chart-5` | Legacy unnamed base palette (shadcn default) — prefer the named tokens in new code |

- Charts MUST use `chart-*` tokens (`text-chart-blue`, `bg-chart-emerald`, `stroke`/`fill` via `var(--chart-*)`)
- NEVER color a chart series with `status-*` tokens, and never derive an entity's status color from `chart-*`
- Exception: a chart that literally encodes status (e.g. error-rate line) may use `status-{status}-icon` for that one series — document it in the component
- All `chart-*` tokens have dedicated dark-mode values — no `dark:` overrides

## Corner Radius
- NEVER use arbitrary radius values (`rounded-[24px]`, `rounded-[32px]`, etc.)
- NEVER use `rounded-2xl` or `rounded-3xl` — use `rounded-xl` (16px) for large radius

| What am I rounding? | Token |
|---------------------|-------|
| Pill / badge / avatar / toggle | `rounded-full` |
| Large standalone card, hero section, full-page panel | `rounded-xl` (16px) |
| Container holding other elements (card, dialog, alert, tabs) | `rounded-lg` (10px) |
| Interactive element (button, input, select, popover, dropdown) | `rounded-md` (8px) |
| Tiny inline element (checkbox, color dot, small chip) | `rounded-sm` (6px) |
| Remove radius (table cells, flush edges) | `rounded-none` |

Shape roles (themeable): the core primitives round through role utilities backed by runtime variables, so a theme scope restyles every block by overriding four variables. Use the role utility when building a primitive of that kind; keep the scale tokens above for everything else.

| Role utility | Variable | Admin default | Used by |
|--------------|----------|---------------|---------|
| `rounded-button` | `--om-radius-button` | `calc(var(--radius) - 2px)` (= `rounded-md`) | `Button`, `IconButton` (non-`fullRadius`) |
| `rounded-field` | `--om-radius-field` | `calc(var(--radius) - 2px)` (= `rounded-md`) | `Input`, `SelectTrigger`, `Textarea`, `DatePicker` trigger (size `lg`/`40` keep `rounded-lg`) |
| `rounded-card` | `--om-radius-card` | `calc(var(--radius) + 6px)` (= `rounded-xl`) | `Card` |
| `rounded-badge` | `--om-radius-badge` | `calc(infinity * 1px)` (= `rounded-full`) | `Badge` |

Override the `--om-radius-*` variables in a theme scope (for example `[data-theme="<name>"] { --om-radius-button: 9999px; }`), never the `--radius-*` utilities. They need no `.dark` override.

Pill vs no-pill chips: the shipped primitives (`Badge`, `Tag` pill variant, `SegmentedControl`, `ActiveFilterChips`) are `rounded-full` by design. When a design explicitly calls for **no-pill chips** (dense filter rows, "Add filter" affordances, toolbar chips), do NOT force the pill primitives — build the chip on semantic tokens with `rounded-md` (or use `Tag shape="square"`). Never mix pill and no-pill chips in one row.

## Typography
- NEVER use arbitrary text sizes (`text-[10px]`, `text-[11px]`, `text-[13px]`, `text-[15px]`)
- NEVER write labels, section headings, field names, menu group titles or table headers in uppercase (`uppercase`, `tracking-wide*`). Use sentence case and let size and color carry the hierarchy. Uppercase is kept only for text that is uppercase by nature: abbreviations (`VISA`), codes, hex values, keyboard keys
- NEVER use arbitrary tracking
- USE Tailwind scale: `text-xs` (12px), `text-sm` (14px), `text-base` (16px), `text-lg` (18px), `text-xl` (20px), `text-2xl` (24px)
- `text-overline` (11px / 16px line-height) is for the smallest chips and counters only, never for labels people read as names
- Source widget typography: `text-compact` is 13px / 20px, `text-ai-body` is 15px / 24px, and `text-title-4` is 32px / 40px. Use these only for the corresponding Figma compositions; ordinary application copy keeps the standard scale.
- Exception: `text-[9px]` for notification badge count and `Avatar size="sm"` initials (documented exceptions)
- Font families come from tokens: `--font-geist-sans` (default UI) and `--font-geist-mono` (`font-mono`) — never declare `font-family` inline

| What text am I styling? | Classes |
|--------------------------|---------|
| Main page title (one per page) | `text-2xl font-bold tracking-tight` |
| Major section heading | `text-xl font-semibold` |
| Subsection / card title | `text-sm font-semibold` |
| Form label | `text-sm font-medium` (use `Label` component) |
| Default body text | `text-sm` |
| Emphasized body text | `text-base` |
| Secondary info, timestamps, hints | `text-xs text-muted-foreground` |
| Section label, field label, menu group title | `text-xs text-muted-foreground` (sentence case) |
| Field label beside its value (key-value rows) | `text-sm text-muted-foreground` (sentence case) |
| Code / technical content | `text-sm font-mono` |

## Feedback
- USE `Alert` for inline messages — `Notice`/`ErrorNotice` are deprecated shells (migration complete; a guard test enforces the BC allowlist — do not add new imports)
- USE `flash()` for transient toast messages
- USE `useConfirmDialog()` for destructive action confirmation
- Every list/data page MUST handle empty state via `<EmptyState>` or `emptyState` prop on DataTable
- Every async page MUST show loading state via `<LoadingMessage>`, `<Spinner>`, or `<DataLoader>`
- Alert API: `status="information|success|warning|error|feature"` × `style="light|lighter|stroke|filled"` × `size="xs|sm|default"` — see `.ai/ui-components.md` § Alert for the full matrix
- The Alert `variant` prop (`destructive`/`info`/…) is **deprecated BC** — in-repo migration complete (2026-07); the lint rule `om-ds/no-legacy-alert-variant` guards against regressions, the shim in `primitives/alert.tsx` stays for third-party code

## Spacing
- USE the spacing roles first. Each role is a token (`--om-space-<role>`) and a Tailwind spacing key, so it works with any spacing utility (`gap-`, `p-`, `px-`, `mt-`, `space-y-`):

| Role | Utility example | Default | Compact |
|------|-----------------|---------|---------|
| Label to its field | `mb-field-label` | 8px | 4px |
| Field to its hint or error | `mt-field-hint` | 8px | 4px |
| Field to the next field | `gap-y-field-stack`, `space-y-field-stack` | 24px | 16px |
| Field group to the next group | `gap-group` | 40px | 24px |
| Horizontal padding in controls | `px-control-x` | 12px | 12px |
| Section inside a page or form | `p-panel` | 16px | 12px |
| Standalone card | `p-card`, `px-card`, `py-card` | 24px | 16px |
| Dialog | `p-dialog` | 24px | 16px |
| Between page sections | `gap-section` | 32px | 24px |
| Page margin | `px-page` | 16px, 24px from 640px | same |
| Gutter between grid columns | `gap-x-gutter` | 16px, 24px from 640px | same |

- Compact density: wrap dense forms, tables and side panels in `<DesignScope density="compact">` (or `data-density="compact"`); every role inside shrinks. `CrudForm density="compact"` sets it for you. Never pick smaller values by hand.
- `DesignScope` also scopes colour mode (`mode`), corner radius (`shape`, `radius`) and direction (`dir`) for a region; see `.ai/ui-components.md` § DesignScope.
- Page grid: `page-grid` is a 12-column grid with the gutter role; forms in one column stop at `max-w-form` (640px).
- `FormField` and `CrudForm` already apply the field roles. Never glue a label, field and hint together with `gap-1` or `space-y-1`.
- Component inner padding, heights and gaps follow `.ai/specs/2026-11-25-component-spacing-standard.md`. Key values: controls 32 / 36 / 40 high with 8 / 12 / 12 px horizontal padding (buttons 12 / 16 / 20), icon gap 8 (4 at sm), 8 between buttons, menus 4 container + 32 px items with 8 px padding, popovers 16, tooltips 4x8 / 8x12, cards 24, dialogs 24, alerts 16, tags 20 / 24 high with 8 px padding, table rows 32 / 40 / 48 with 16 px cell padding.
- No half steps (2, 6, 10, 14 px) for padding, margin or gap anywhere, inside controls included; height drives vertical padding of controls and rows.
- Inside a component, fall back to the 4px scale: `1` (4px), `2` (8px), `3` (12px), `4` (16px), `6` (24px), `8` (32px), `12` (48px).
- NEVER use arbitrary spacing values (`p-[13px]`, `gap-[10px]`, `mt-[7px]`, etc.)
- NEVER use half-steps (`0.5`, `1.5`, `2.5`, `3.5`) for layout spacing; they break the grid

| Inside a component | Classes |
|---------------------|---------|
| Icon-to-text gap, chip internals, tight inline flex | `gap-1` (4px) or `gap-2` (8px) |
| Standard gap between inline/flex items | `gap-2` (8px) — **default** |
| Gap between distinct items in a list (cards, rows) | `gap-3` (12px) or `gap-4` (16px) |
| Padding inside a compact container (tag, inline panel, row) | `p-3` (12px) |

## Opacity & Transparency
- NEVER invent new opacity values ad hoc — stick to the DS scale
- NEVER use arbitrary opacity (`opacity-[0.33]`, `bg-black/[0.22]`)
- USE the standard values: `5`, `10`, `20`, `30`, `50`, `70`, `80`, `90`, `95`, `100`

| What am I making transparent and why? | Value |
|---------------------------------------|-------|
| Disabled state on any control | `disabled:opacity-50` |
| Hover dim effect | `hover:opacity-80` |
| Restore full opacity | `opacity-100` |
| Hidden but layout-preserving | `opacity-0` |
| Modal / centered dialog backdrop | `bg-black/50` |
| Drawer / side panel backdrop | `bg-black/20` |
| Frosted surface (sticky header, floating card) | `bg-background/80` |
| Nearly-opaque surface | `bg-background/95` |
| Subtle tint (muted background, zebra row) | `bg-muted/30` |
| Medium tint (hover/selected list row) | `bg-muted/50` |
| Very subtle highlight (selected primary/destructive) | `bg-primary/5` or `bg-destructive/5` |
| Soft highlight (active primary/destructive) | `bg-primary/10` or `bg-destructive/10` |
| Hover on primary/destructive button | `bg-primary/90` or `bg-destructive/90` |
| Selected surface tint (selection accent) | `bg-accent-indigo/5` with `border-accent-indigo` |
| Hover for actions on a selected / accent-tinted surface | `bg-accent-indigo/10` |
| Softened border | `border-border/70` |

## Z-Index (Layering)
- NEVER use arbitrary z-index values (`z-[1000]`, `z-[9999]`, `z-[60]`, etc.)
- NEVER use numeric `z-10`/`z-20`/`z-40`/`z-50` for elements that overlap **other components** — use semantic tokens
- Numeric `z-*` is OK **only** for local stacking inside a single component

| What is this element? | Token | Value |
|-----------------------|-------|-------|
| Normal page content | no class / `z-base` | 0 |
| Sticky header/footer | `z-sticky` | 10 |
| Inline dropdown rendered in-place (no portal) | `z-dropdown` | 20 |
| Backdrop behind modal/drawer | `z-overlay` | 30 |
| Modal, dialog, drawer, side panel | `z-modal` | 40 |
| Portaled overlay content (popover, select menu, combobox suggestions) | `z-popover` | 45 |
| Toast / flash message | `z-toast` | 50 |
| Modal stacked above another modal/drawer (confirm-on-drawer, dialog-in-dialog) | `z-modal-elevated` | 55 |
| Tooltip | `z-tooltip` | 60 |
| Global notice bar (cookie banner, system-wide) | `z-banner` | 70 |
| Always-on-top (dev tools, AI chat, command palette) | `z-top` | 100 |

`z-popover` (45) sits above `z-modal` (40) so dropdowns/selects/popovers opened from inside a modal, drawer, or filter side panel render above the panel rather than behind it. Tooltips stay highest among floating UI (60 > 45) because a tooltip on a button inside a popover must remain visible. Tokens defined in `globals.css` as `--z-index-*`. Do NOT add new numeric values — add a token to the scale.

## Shadows
- NEVER use arbitrary shadow values (`shadow-[...]`)
- NEVER use colored shadows (e.g. `shadow-violet-500/25`) except for brand-specific decorative elements (AI dot)
- NEVER build glow effects — no colored box-shadow halos and no radial-gradient glow backgrounds; for emphasis use solid color, border, scale, or opacity

| What elevation does this element need? | Token |
|----------------------------------------|-------|
| Flat element with subtle depth (input, checkbox, button) | `shadow-xs` |
| Card, panel, or section on a page | `shadow-sm` |
| Hover state or slightly elevated card | `shadow-md` |
| Dialog, overlay, or popover | `shadow-lg` |
| Floating panel (dockable chat, side drawer) | `shadow-xl` |
| Top-level modal or command palette | `shadow-2xl` |
| Focus halo on a custom focusable element | `shadow-focus` (composite two-ring token — see Focus States) |
| Remove shadow | `shadow-none` |

`--shadow-switch-thumb` exists for the Switch primitive's thumb only — component-internal, do not reuse.

## Motion & Transitions
- NEVER use arbitrary duration values (`duration-[250ms]`, etc.)
- NEVER use `transition` without specifying the property — prefer `transition-colors`, `transition-opacity`, `transition-transform` over `transition-all`
- USE `transition-all` only when multiple unrelated properties change simultaneously

| What is animating? | Classes |
|--------------------|---------|
| Hover color/background change | `transition-colors duration-150` |
| Fade in/out | `transition-opacity duration-150` |
| Rotation or scale (chevron, icon) | `transition-transform duration-150` |
| Dropdown/popover opening | `duration-200 ease-out` |
| Dialog/modal opening | `duration-300 ease-out` |
| Dialog/modal closing | `duration-200 ease-in` |
| Loading spinner | `animate-spin` |
| Loading placeholder | `animate-pulse` |
| Panel sliding in | `animate-slide-in` (0.3s ease-out) |
| Accordion/collapsible | `animate-accordion-down` / `animate-accordion-up` |

Duration: **150ms** for micro-interactions, **200ms** for standard transitions, **300ms** for large layout changes.

## Content & Copy
- NEVER use "·" (middot) as a separator in UI text — use an em dash "—" or restructure the sentence
- NEVER use raw amber/yellow text or fills in chips and badges (weak contrast) — warning chips go through `status-warning-*` tokens (the `text` role is darkened for contrast); for non-warning emphasis use `foreground`, `emerald`/success, or `destructive`

## Status Display
- USE `StatusBadge` for entity status display — NEVER hardcode colors on Badge
- Define a `StatusMap` per entity type in your module:
```typescript
import type { StatusMap } from '@open-mercato/ui/primitives/status-badge'

const dealStatusMap: StatusMap<'open' | 'won' | 'lost'> = {
  open: 'info',
  won: 'success',
  lost: 'error',
}
```

## Forms
- USE `FormField` wrapper for standalone forms (portal, auth, custom pages)
- CrudForm handles field layout internally — do NOT wrap CrudForm fields in FormField
- Every input MUST have a visible label (never placeholder-only)
- Error messages use `text-status-error-text` (FormField handles this automatically)

## Icons
- USE `lucide-react` for ALL UI icons — NEVER inline `<svg>` elements
- Icon sizes: `size-3` (12px), `size-4` (16px, default), `size-5` (20px), `size-6` (24px)
- Stroke width: 2 (lucide default) — do NOT override per-instance
- Icon-only buttons MUST have `aria-label`
- Brand/logo icons (Stripe, Google, etc.) = standalone SVG files in `public/brands/` or integration-provided assets

## Sections
- USE `SectionHeader` for detail page section headers (title + count + action)
- USE `CollapsibleSection` when section content should be collapsible

## Tables
- Lists of records in the backend use `DataTable`. Use the `Table` primitive for small static or embedded tables. Never hand-roll `<table>` markup
- **Header**: one row, sentence case, muted text, the same horizontal padding as the cells, so each label lines up with its column content. A column without a text label (selection, row actions) still gets an `sr-only` label
- **Sorting**: a column is sortable whenever people compare or look up its values: names, dates, amounts, counts, statuses. Selection, action, avatar and free-text columns are not sortable. Use `TableSortHead` (`TableSortButton` when the header cell holds another control) or `sortable` on `DataTable`
  - The label is the control: flat text with a small chevron after it, no button background. A faint two-way chevron means sortable and unsorted, a single chevron shows the direction, and the sorted label takes `text-foreground`
  - `aria-sort` goes on the header cell. One column is sorted at a time, and a default sort shows its direction on load
  - Lists paged on the server sort on the server (`DataTable` `sorting` with `onSortingChange`). Never sort only the rows of the current page
- **Alignment**: text and status left. Numbers, amounts and durations right with `tabular-nums`, and their header right too (`align="right"`). Row actions sit in the last column
- **Rows**: 32 / 40 / 48 px through `size` (`compact`, `default`, `comfortable`) with 16 px cell padding. Never set row heights by hand. One line per cell, truncated with the full value in a tooltip; only the leading identity cell may take a second, muted line
- **Selection**: the checkbox column comes first. Bulk actions go to the `bulk-action-bar` block, not into the header row
- **Row actions**: `RowActions` in the last column. At most one inline action, the rest in the menu, destructive ones always in the menu
- **States**: loading keeps the header and shows skeleton rows (`isLoading`). Empty keeps the header and shows `EmptyState` in the body. A failed load shows `ErrorMessage` with a retry
- **Footer**: pagination under the table with the result count; page size at most 100
- **Frame**: the table container is the frame. See "Frames: one level only"
- **Narrow screens**: the table scrolls sideways inside its container. Keep the identity column in view (`stickyFirstColumn`) and hide low-priority columns before considering any other layout

## Components — quick reference
| I need to… | Use this |
|---|---|
| Show an error/success/warning message inline | `<Alert status="error\|success\|warning\|information\|feature" style="light\|lighter\|stroke\|filled">` |
| Show a toast notification | `flash('message', 'success\|error\|warning\|info')` |
| Confirm a destructive action | `useConfirmDialog()` |
| Display entity status (active, draft, etc.) | `<StatusBadge variant={statusMap[status]} dot>` |
| Display a user-applied entity tag | `<Tag variant={tagMap[tag.type]} dot>` |
| Display a user / entity avatar with initials | `<Avatar label="Jan Kowalski" size="md">` |
| Display multiple avatars overlapping | `<AvatarStack max={4}><Avatar .../></AvatarStack>` |
| Show a keyboard shortcut hint | `<KbdShortcut keys={['⌘', 'Enter']}>` |
| Wrap a form field with label + error | `<FormField label="..." error={...}>` |
| Build a section header with count + action | `<SectionHeader title="..." count={n} action={...}>` |
| Build a collapsible section | `<CollapsibleSection title="...">content</CollapsibleSection>` |
| Filter tabs with unread/result counts | `<Tabs variant="underline">` + `<TabsTrigger count={n}>` (see NotificationPanel) |
| Side sheet / secondary form | `<Drawer>` + `DrawerContent/Header/Body/Footer` — never a hand-rolled fixed panel |
| Single-month date picker | `DatePicker` — header click opens the built-in month/year grid; do not build custom month navigation |

## Reference Implementation
When building a new module UI, use the **customers module** as reference:
- List page: `packages/core/src/modules/customers/backend/customers/people/page.tsx`
- Detail page: `packages/core/src/modules/customers/backend/customers/people/[id]/page.tsx`
- Create page: `packages/core/src/modules/customers/backend/customers/people/create/page.tsx`
- Status mapping: `packages/core/src/modules/customers/components/formConfig.tsx`

## Breakpoints (Responsive Design)
- NEVER use arbitrary media queries (`[min-width:850px]:...`) — stick to the Tailwind scale
- NEVER use `max-*` (desktop-first) — our approach is **mobile-first**
- USE the Tailwind scale: `sm` (640px), `md` (768px), `lg` (1024px), `xl` (1280px), `2xl` (1536px)

| At what screen size should this layout change? | Breakpoint |
|------------------------------------------------|------------|
| Stacked buttons/labels → inline row | `sm:flex-row sm:items-center` |
| Form field full-width → half-width side-by-side | `md:grid-cols-2` |
| Dashboard 1-col → 2-col layout | `md:grid-cols-2` (not `sm:`) |
| 2-col → 3-col dashboard | `lg:grid-cols-3` |
| Sidebar collapse → always-visible | `lg:grid-cols-[240px_1fr]` |
| 4th column for dense dashboards | `xl:grid-cols-4` |
| Constrain max content width | `max-w-screen-2xl mx-auto` |
| Show/hide based on device | `hidden lg:block` or `lg:hidden` |

`md:` is the first breakpoint for layout changes. Backend sidebar collapses at `lg:` (1024px) — mobile drawer is shown below that.

## Borders (Widths & Styles)
- NEVER use arbitrary border widths (`border-[3px]`, `border-[1.5px]`)
- USE the Tailwind scale: `border` (1px), `border-2` (2px), `border-4` (4px), `border-0` (reset)
- Always pair border width with a semantic color token (`border-border`, `border-input`, `border-status-*-border`, `border-destructive`)
- NEVER use hardcoded Tailwind shades (`border-gray-300`, `border-slate-200`, `border-blue-500`)

| What is this border for? | Classes |
|--------------------------|---------|
| Standard container edge (card, input, dialog, divider) | `border border-border` — **default** |
| Input/form control edge | `border border-input` |
| Active tab indicator (bottom underline) | `border-b-2 border-primary` |
| Selected / active state emphasis | `border-2 border-primary` or `border-2 border-ring` |
| Left-accent indicator (notices, status highlights) | `border-l-4 border-status-{status}-border` |
| Empty state / placeholder / drop zone | `border border-dashed border-border` |
| Horizontal divider between sections | `border-t border-border` (use `<Separator>` when possible) |
| Error state on input | `aria-invalid:border-destructive` |
| Remove border | `border-0` |

### Frames: one level only
A frame is a surface with a border and a radius: a card, a panel, a bordered table or list container, a bordered section.

- NEVER place a frame directly inside another frame. Nested frames spend 16 to 24 px of padding per level on every side and add lines that carry no meaning.
- A page is not a frame. Do not wrap page content in a bordered container; the page already has its padding (`p-page`).
- Inside a frame, separate groups with spacing, a heading, a divider (`border-t border-border` or `<Separator>`) or a muted background (`bg-muted/40`), not with another border.
- Padding belongs to one level. A container that sits inside a padded parent adds no outer padding of its own.
- A preview, dialog or drawer counts as the frame for what it shows. Content rendered inside it starts without a frame.
- Controls are not frames: inputs, buttons, chips, badges and table rows inside a frame are fine.

| Situation | Do | Do not |
|-----------|----|--------|
| Sections on a detail page | Heading plus spacing, optional `border-t` between sections | A bordered card per section inside a bordered page container |
| A list or table on a page | One bordered table container on the page background | The table container inside a card |
| Groups of fields in a card or dialog | Headings and `gap-group`, or a divider | A bordered box per group |
| A highlighted note inside a card | `bg-muted/40 rounded-md` without a border, or a left accent | A second bordered box |

## Focus States (Accessibility)
- NEVER use `focus:` for rings/outline — use `focus-visible:` (rings appear on keyboard nav only)
- NEVER use hardcoded focus colors (`focus-visible:ring-blue-500`, etc.)
- USE `aria-invalid:` for error state rings

Standard focus recipe (the Figma two-ring halo — white inner ring + soft outer ring via `--focus-ring-inner`/`--focus-ring-outer`):
```
focus-visible:outline-none focus-visible:shadow-focus
```

| What focus treatment? | Classes |
|-----------------------|---------|
| Button / Input / Select / standard form control | Already handled by the primitive |
| Custom focusable element (div with tabIndex, link, interactive row) | `focus-visible:outline-none focus-visible:shadow-focus` |
| Legacy ring recipe (`focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2`) | Still present in a few primitives — do not copy into new code; migrate to `shadow-focus` when touching the file (Boy Scout Rule) |
| Tight layout where the halo overflows | `focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-offset-0` |
| Error state needing red focus ring | Add `aria-invalid:ring-destructive aria-invalid:ring-2` |
| Menu item / dropdown item | `focus:bg-accent focus:text-accent-foreground` (without `-visible`) |
| Disable focus ring | `focus-visible:ring-0` (rare — accessibility concern) |

Ring on `focus-visible:` for keyboard accessibility; bg/text on `focus:` for visual affordance.

## Dark Mode
- NEVER add `dark:` overrides on semantic tokens (`text-foreground`, `bg-muted`, `bg-card`, etc.) — they already flip
- NEVER add `dark:` overrides on status tokens (`bg-status-*`, etc.) — they have dedicated dark values
- NEVER pair hardcoded Tailwind status colors with `dark:` fallbacks (e.g. `bg-amber-50 dark:bg-amber-950/40`)

Legitimate `dark:` use cases:
- `dark:prose-invert` — Tailwind Typography plugin (content module)
- shadcn primitives that touch `--input` directly — part of component internals
- Brand/decorative colors that genuinely need different dark values (violet AI dot, rare cases)

If you find yourself writing `dark:{something}`, first check whether a semantic token already handles that context.

## Boy Scout Rule
When modifying a file that contains hardcoded status colors (`text-red-*`, `bg-green-*`, etc.), arbitrary text sizes (`text-[11px]`), or `dark:` overrides on status colors, you MUST migrate at minimum the lines you touched to semantic tokens.
