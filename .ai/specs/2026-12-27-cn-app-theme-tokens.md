# App Theme Tokens in cn()

> **Issue:** #13339
> **Status:** Draft, awaiting maintainer decisions (see Open Questions)

## TLDR

**Key Points:**
- `cn()` from `@open-mercato/shared/lib/utils` knows only the framework's own theme tokens. An app-defined `text-hero` is read as a text color, so `cn('text-primary-foreground', 'text-hero')` returns `text-hero` and a primary `Button` loses its label color (#13339).
- Add one public function, `registerClassMergeTokens(tokens)`, that takes token names grouped by Tailwind theme namespace. `cn()` keeps its signature and, without a registration, its exact output.
- The registry is plain data on `globalThis`. `cn()` rebuilds its merger only when that data changes.

**Scope:**
- `packages/shared`: the registry, the public function, and the lookup inside `cn()`.
- App shell (`apps/mercato` and the create-app template): an app-owned token stylesheet, a registration file, and two imports.
- Template `ds:check`: report app tokens that are declared in CSS but not registered.
- Documentation in the design system rules and the customization guide.

**Out of scope:** generating the registration from CSS, `@open-mercato/storefront-ui`, tokens per tenant, and the framework's own unregistered tokens (listed under Problem Statement).

**Concerns:**
- `cn()` is used by every UI primitive (`packages/ui/src` imports it in 178 files), so the no-registration path must stay byte-identical.
- The registration has to run once in the server process and once in the browser. Registering on the server alone causes a hydration mismatch.

## Open Questions (for maintainers)

The rest of this document is written with the recommended answer applied. A different answer changes only the parts named here.

- **Q1. API shape: token names, or the raw tailwind-merge `ConfigExtension` proposed in the issue?** Recommendation: token names. A raw config makes the tailwind-merge configuration format a public Open Mercato contract. Affects: API Contracts.
- **Q2. Should the first version also generate the registration from CSS?** Recommendation: no. Ship the function and a `ds:check` rule first. A generator would call the same function, so it can follow without a contract change. Affects: a possible Phase 4.
- **Q3. Which namespaces belong to the first version?** Recommendation: `text`, `font-weight`, `shadow`, `radius`, `spacing`. Unknown names in the first three make `cn()` drop an unrelated class, and the framework already registers its own names in the last two. Others can be added later. Affects: `ClassMergeTokenNamespace`.
- **Q4. Where may an app declare its own `@theme` tokens?** The published guide says never to edit `globals.css` and to keep `@theme` out of `theme.css`, which leaves no supported place. Recommendation: a new app-owned `src/app/theme-tokens.css`, imported by `globals.css`. Affects: Phase 2.
- **Q5. Should the `ds:check` rule fail the check or only warn?** Recommendation: fail. It does nothing until an app declares a token, and the existing ignore file still applies. Affects: Phase 3.
- **Q6. Should `@open-mercato/storefront-ui` read the same registry?** Recommendation: no, keep the package isolated as its spec requires. Affects: nothing in this plan.

## Overview

The framework theme is a Tailwind 4 `@theme` block in the app's `globals.css`. Tailwind generates a utility for each token, and `cn()` merges class lists with tailwind-merge. tailwind-merge does not read CSS, so it has to be told the names of custom tokens. The framework does that for its own names in `packages/shared/src/lib/utils.ts`. An app cannot, because the merger is a module-level constant.

The audience is the developer of a standalone app or a custom module who adds a type size, elevation, radius or spacing step to the scale. The benefit is that app tokens then behave in `className` like the framework's own.

> **Market Reference**: tailwind-merge documents `extendTailwindMerge` as the way to add theme values, and shadcn/ui handles the same need by giving each app its own copy of `cn`. The first is adopted internally. The second is rejected because Open Mercato primitives ship in packages and import one shared `cn`; an app-local copy would never reach them.

## Problem Statement

### Current behavior

`cn()` was bundled from `packages/shared/src/lib/utils.ts` at main `0789c404de` with tailwind-merge 3.6.0 and run on these inputs. The file is identical in v0.11.0. `hero`, `heavy`, `raised`, `tile` and `stage` stand for app tokens.

| Input | Output | Effect |
|-------|--------|--------|
| `text-primary-foreground`, `text-overline` | both kept | Framework token, correct |
| `text-primary-foreground`, `text-hero` | `text-hero` | Color lost |
| `text-hero`, `text-primary-foreground` | `text-primary-foreground` | Size lost |
| `text-sm`, `text-hero` | both kept | CSS order decides the size |
| `font-sans`, `font-heavy` | `font-heavy` | Font family lost |
| `shadow-red-500`, `shadow-raised` | `shadow-raised` | Shadow color lost |
| `shadow-md`, `shadow-raised` | both kept | CSS order decides the shadow |
| `rounded-md`, `rounded-tile` | both kept | CSS order decides the radius |
| `p-4`, `p-stage` | both kept | CSS order decides the padding |
| `text-primary`, `text-brand-new` | `text-brand-new` | Correct, colors need no registration |

There are two failure classes. For `text`, `font-weight` and `shadow`, tailwind-merge assigns the unknown name to another group and drops an unrelated class. For the remaining namespaces the conflict is not resolved and both classes stay.

`Button` shows the first class directly. It passes the caller's `className` through `cn(buttonVariants({ variant, size, className }))`, so `<Button className="text-hero">` renders without `text-primary-foreground`.

### Why an app cannot solve it today

- The merger is a constant in `@open-mercato/shared`, and the primitives import that `cn` directly. A `cn` defined in the app does not affect them.
- `text-[length:var(--text-hero)]` merges correctly, but the template's `ds:check` rejects arbitrary values.
- `text-(length:--text-hero)` merges correctly and passes `ds:check`. It is a usable interim workaround, but it omits the token's paired line height, and nothing warns a developer who writes the generated `text-hero` utility.
- The customization guide tells apps not to edit `globals.css` and not to put `@theme` in `theme.css`. A separately imported stylesheet that only contains `@theme` produces no utilities either (checked with Tailwind 4.3.3).

### Related but separate

Some framework tokens are also unknown to the shared `cn`: `shadow-focus`, `shadow-switch-thumb`, the `z-*` scale, `max-w-form` and `tracking-badge-small`. For example, `cn('shadow-xs', 'shadow-focus')` keeps both. Registering them changes the output of existing primitives, so that belongs in its own bug fix with its own visual check.

## Proposed Solution

### Registration function

```ts
import { registerClassMergeTokens } from '@open-mercato/shared/lib/class-merge-tokens'

registerClassMergeTokens({ text: ['hero'], radius: ['tile'] })
```

- Keys are Tailwind theme namespaces and values are token names without the prefix: `--text-hero` becomes `text: ['hero']`.
- Calls are additive and idempotent. An app and a custom module can both register, in any order.
- Registering a name that is already known changes nothing and does not rebuild the merger.
- A name that is empty or contains characters outside letters, digits, `_`, `.` and `-`, or that starts with `-`, is ignored with a logged warning. `registerLocales` treats unknown codes the same way.

### Lookup in cn()

`cn()` compares the current registry snapshot with the one its merger was built from. If they differ, it builds a new merger and then merges. Nothing else changes for callers.

### Behavior after registration

These results come from a prototype of the design with the same tailwind-merge version and `hero`, `heavy`, `raised`, `tile` and `stage` registered.

| Input | Output |
|-------|--------|
| `text-primary-foreground`, `text-hero` | both kept |
| `text-sm`, `text-hero` | `text-hero` |
| `leading-6`, `text-hero` | `text-hero`, same as `text-lg` |
| `font-sans`, `font-heavy` | both kept |
| `font-semibold`, `font-heavy` | `font-heavy` |
| `shadow-red-500`, `shadow-raised` | both kept |
| `rounded-button`, `rounded-tile` | `rounded-tile` |
| `px-card`, `p-stage` | `p-stage` |

### Design Decisions

| Decision | Rationale |
|----------|-----------|
| Token names, not a tailwind-merge config | Keeps tailwind-merge an internal dependency. Names are serializable, so several copies of the package can share them. An app also cannot override the framework's groups by accident |
| Store data on `globalThis`, not a merger instance | Next.js loads the module separately for server components and for server rendering of client components. The same pattern already serves the locale registry |
| Compare snapshot identity in `cn()` | No event wiring and no ordering between the registry and `cn`. Each copy of `cn` updates itself |
| Additive, no unregister | Several owners can register. Removing a token is a source edit, and the next process start applies it |
| Explicit registration with a drift check | Token names stay reviewable, and no build step has to interpret CSS |

### Alternatives Considered

| Alternative | Why Rejected |
|-------------|--------------|
| Raw hook `extendClassMerge(config)` from the issue | Exposes tailwind-merge types, validator functions and `override` as public API. A tailwind-merge major would become an Open Mercato breaking change |
| Generated file that `cn` imports | `@open-mercato/shared` ships as built `dist` and is not in the app's `transpilePackages`. It has no path to the app's `.mercato/generated/` without an alias in every resolver (Turbopack, webpack, Jest, workers). A generated file would still have to call a registration function |
| Generated file that calls the registration function | Viable later (Q2). It needs CSS parsing, a new generated-file contract and a watch rule, and it misses sizes declared with `@utility`, which is how all four framework sizes are defined. Reading `globals.css` would also register framework tokens such as `shadow-focus` and change primitives without an opt-in |
| Module override domain or DI service | `cn` is synchronous and runs in the browser. DI containers are server-side, and client overrides are dispatched from lazy chunks that hydration does not wait for (`ClientBootstrap.tsx`) |
| `createCn(config)` factory | Primitives import `cn` directly, so an app instance would not reach them. A React context would not work in server components |
| Treat every unknown `text-*` as a size | Moves the failure to app colors, which are more common and work today |
| Documentation only | Leaves a silent failure in the public `className` prop of every primitive. The workaround is still documented for versions without the function |

## User Stories / Use Cases

- **An app developer** wants to **use a named type size on a framework button** so that **the button keeps its variant color**.
- **A custom module author** wants to **register the module's tokens next to the app's** so that **neither overwrites the other**.
- **An app developer** wants to **learn about a forgotten registration from `ds:check`** so that **the problem is not found in a screenshot**.

## Architecture

```
src/app/theme-tokens.css --@import--> globals.css --> Tailwind --> .text-hero { ... }

src/app/theme-tokens.ts --> registerClassMergeTokens()
        ^            ^                |
   layout.tsx   instrumentation-      v
   (server)     client.ts        globalThis snapshot --> cn() --> primitives
                (browser)
```

### Shared package

Two files, split like `locale-set.ts` and `locale-registry.ts`:

- `lib/class-merge-registry.ts` holds the namespace list, the types and the snapshot access. It has no imports, so `utils.ts` stays cheap in client bundles.
- `lib/class-merge-tokens.ts` holds `registerClassMergeTokens` with validation and logging, and re-exports the types.

The change in `utils.ts`:

```ts
let mergedTokens = readClassMergeTokens()
let mergeClasses = createClassMerger(mergedTokens)

export function cn(...inputs: ClassValue[]) {
  const currentTokens = readClassMergeTokens()
  if (currentTokens !== mergedTokens) {
    mergeClasses = createClassMerger(currentTokens)
    mergedTokens = currentTokens
  }
  return mergeClasses(clsx(inputs))
}
```

`createClassMerger` calls `extendTailwindMerge` with today's framework configuration. It appends registered names to `extend.theme`, whose keys in tailwind-merge 3 match the namespaces used here. With no registration the configuration equals the current one. It reads only the namespaces it knows, so a different copy of the package can add one safely.

### Load order

| Runtime | Where registration happens | Covers |
|---------|----------------------------|--------|
| Server process | `src/app/layout.tsx` imports `./theme-tokens` | Server components, and server rendering of client components through `globalThis` |
| Browser | `src/instrumentation-client.ts` imports `@/app/theme-tokens` | Hydration, client navigation, `global-error.tsx`, module-level `cn()` constants |

`instrumentation-client.ts` already exists in the template to run code before any app code in the browser. `AppProviders.tsx` is not used, because `global-error.tsx` replaces the root layout and does not load it.

The order was tested in a minimal Next.js 16.4.5 app with the prototype registry. Each page calls `cn()` in a server component, in a client component and in a module-level constant, and is checked in a browser. The first three rows ran with Turbopack.

| Registration imported by | Server HTML | After hydration | After client navigation | `global-error` |
|--------------------------|-------------|-----------------|-------------------------|----------------|
| Layout only | correct | mismatch reported in dev | color lost | not tested |
| `AppProviders` only | server component wrong on the first request | correct | correct | not tested |
| Layout and `AppProviders` | correct | correct | correct | color lost |
| Layout and `instrumentation-client` (chosen) | correct | correct, no mismatch | correct | correct |

The chosen row was run with Turbopack and with webpack, in `next build` plus `next start` and in `next dev`, on a static and a dynamic page. `global-error` was checked in the production builds only.

Server code that never loads the root layout, such as a route handler, does not see the tokens unless it imports the registration file itself. No route handler in `packages/*/src` calls `cn()` today.

### Several copies of the package

Two copies of `cn` that read the same snapshot returned the same results in the prototype. A copy older than this change ignores the registry and behaves as it does today.

### Hot reload

In the same app, adding a token during `next dev` corrected render-time `cn()` calls without a restart. Because `instrumentation-client.ts` depends on the file, the browser reloads the page. Removing a token, or changing one used in a module-level constant on the server, takes effect after the dev server restarts. The guide states this.

### Performance

Measured on Node 24 with a full `Button` class list. A cached call took 371 to 385 ns without the registry check and 377 to 410 ns with it, which is within run-to-run variation. Building a merger and doing the first merge took 0.6 ms at the median and 2.9 ms at most. That happens once per process and once per page load, because later registrations of known names keep the snapshot. A rebuild also starts an empty tailwind-merge cache, so no stale result survives.

### Frontend Architecture Contract

- **Server/client boundary:** unchanged. The registration file has no directive and is safe in both graphs.
- **`"use client"` ledger:** no new client files.
- **Client bundle:** the registry, the function and the app's names. The logger it uses is already loaded by `ClientBootstrap.tsx`.
- **Providers and bootstrap:** no new provider and no change to `ClientBootstrap`.

### Commands & Events

None.

## Data Models

None. The registry is process-local, app-level and never derived from a tenant or a request. It holds one frozen snapshot, `Partial<Record<ClassMergeTokenNamespace, readonly string[]>>`, under `__openMercatoClassMergeTokens__`.

## API Contracts

No HTTP contract changes. New TypeScript exports from `@open-mercato/shared/lib/class-merge-tokens`:

```ts
export type ClassMergeTokenNamespace = 'text' | 'font-weight' | 'shadow' | 'radius' | 'spacing'

export type ClassMergeTokens = Partial<Record<ClassMergeTokenNamespace, readonly string[]>>

export function registerClassMergeTokens(tokens: ClassMergeTokens): void
```

`cn(...inputs: ClassValue[])` keeps its signature. The function is not re-exported from `lib/utils`, so `utils` does not pull in the logger.

Colors are not a namespace, because tailwind-merge already accepts any color name. A size must not share its name with a color. Registering `text: ['primary']` makes `cn('text-foreground', 'text-primary')` keep both classes, which breaks framework colors. The guide says so, and the Phase 3 rule reports it.

## Internationalization (i18n)

None. The warning is a developer log.

## UI/UX

No visual change without a registration. After registration, a primitive renders the variant color together with the app's size.

## Configuration

None. No environment variables.

## Relation to storefront-ui

`packages/storefront-ui/src/lib/cn.ts` registers its `sf-*` names in a local copy of `cn`. That package may not import any `@open-mercato/*` package (storefront app spec, section 3.2), and a CI guard enforces it. This spec leaves it unchanged. It has the same limit for unknown names: its `cn('text-primary-foreground', 'text-hero')` also returns `text-hero`. If a storefront needs its own names, the package can export a function with the same input shape and its own registry, in a separate change.

## Migration & Backward Compatibility

Nothing is required of existing apps. Without a call, `cn()` uses the same configuration as today.

| Surface | Category (`BACKWARD_COMPATIBILITY.md`) | Change |
|---------|----------------------------------------|--------|
| `registerClassMergeTokens` and its types | 2, 3 | New, additive |
| `@open-mercato/shared/lib/class-merge-tokens` | 4 | New import path, additive |
| `cn` | 3 | Signature unchanged, output unchanged without registration |
| tailwind-merge configuration | none | Stays internal |

The implementation adds rows for `cn` and `registerClassMergeTokens` to section 3 of that document, and a fragment in `upgrade-notes/unreleased/`. An existing app adopts the feature by creating the two files from Phase 2 and adding three import lines. After registering, an app should review places where it relied on both classes being present, for example `leading-6 text-hero`.

Rollback is removing the registration import. No data is involved.

## Implementation Plan

### Phase 1: Shared function

1. Add `class-merge-registry.ts` and `class-merge-tokens.ts`, and read the snapshot in `cn()`.
2. Extend the unit tests as listed under Testing Strategy.
3. Document the function, the interim workaround and the color-name rule in `.ai/ds-rules.md` (Typography) and in the `packages/shared/AGENTS.md` import table. Add the upgrade note and the compatibility rows.

This phase is usable alone: an app can add the registration file and imports by hand.

### Phase 2: App shell

1. Add `src/app/theme-tokens.css` with a commented example and no active tokens. Import it in `globals.css` after the existing `@import` lines.
2. Add `src/app/theme-tokens.ts` with an empty registration. Import it in `layout.tsx` and `instrumentation-client.ts`.
3. Mirror both files and all three imports between `apps/mercato` and the template.
4. Add a section on app tokens to `apps/docs/docs/customization/brand-your-app.mdx`, including the hot reload notes, and correct its statement about where `@theme` may go.

### Phase 3: Drift check in ds:check

1. Read the `@theme` blocks of `src/app/theme-tokens.css` and report each token of a supported namespace whose name is missing from `src/app/theme-tokens.ts`. Skip modifiers such as `--text-hero--line-height`.
2. Report a registered `text` name that matches a `--color-*` token in `globals.css` or `theme-tokens.css`.
3. Do nothing when the stylesheet does not exist, so older apps can take the script unchanged. Findings use the existing `.ds-check-ignore`.

The rule reads only the app-owned stylesheet for missing names. Scanning `globals.css` would report framework tokens such as `--shadow-focus`.

### Deferred

- Generating the registration from `theme-tokens.css` (Q2).
- More namespaces, such as `tracking`, `leading` and `container` (Q3).

### File Manifest

| File | Action | Purpose |
|------|--------|---------|
| `packages/shared/src/lib/class-merge-registry.ts` | Create | Types and snapshot |
| `packages/shared/src/lib/class-merge-tokens.ts` | Create | Public function |
| `packages/shared/src/lib/utils.ts` | Modify | Snapshot lookup in `cn()` |
| `packages/shared/src/lib/__tests__/utils-classes.test.ts` | Modify | Merge results |
| `packages/shared/src/lib/__tests__/class-merge-tokens.test.ts` | Create | Registry behavior |
| `{apps/mercato,packages/create-app/template}/src/app/theme-tokens.{css,ts}` | Create | App-owned tokens and registration |
| `{apps/mercato,packages/create-app/template}/src/app/{globals.css,layout.tsx}` | Modify | Imports |
| `{apps/mercato,packages/create-app/template}/src/instrumentation-client.ts` | Modify | Import |
| `packages/create-app/template/scripts/ds-check.mjs` | Modify | Drift check |
| `.ai/ds-rules.md`, `packages/shared/AGENTS.md`, `apps/docs/docs/customization/brand-your-app.mdx`, `BACKWARD_COMPATIBILITY.md`, `upgrade-notes/unreleased/` | Modify | Documentation |

### Testing Strategy

| Level | Coverage |
|-------|----------|
| Unit, `shared` | Existing `utils-classes` tests pass unchanged. Every row of the two result tables above. Registration before and after the first `cn()` call. Repeated registration keeps the snapshot. Two isolated copies of `utils` agree. Invalid names are ignored and logged |
| Unit, `ui` | `Button` with a registered size keeps `text-primary-foreground`. Server render followed by hydration reports no mismatch |
| Unit, `create-app` | Both shells contain the two registration imports and the CSS import. `ds:check` reports a missing name and a color collision, and stays silent for a stub file, a missing file and a `--line-height` modifier |
| Integration | Extend `yarn test:create-app:integration`: add a token and a page with a default `Button` to the scaffold, build it, and check the class list in the HTML, after hydration and after client navigation |

Tests that register tokens clear `__openMercatoClassMergeTokens__` afterwards.

### Acceptance Criteria

- With a registered `hero` size, `<Button className="text-hero">` has `text-primary-foreground` and `text-hero`, and not `text-sm`, in the HTML and after hydration.
- Without a registration, the existing `cn` and primitive tests pass without edits.
- A token declared in `theme-tokens.css` but not registered fails `yarn ds:check` with its name.

## Risks & Impact Review

#### Registration missing in one runtime
- **Scenario**: An app imports the registration only in the layout. Server HTML keeps the color, the browser computes a different class list, and the color disappears after client navigation.
- **Severity**: Medium
- **Affected area**: Primitives that receive app tokens in that app
- **Mitigation**: The template ships both imports, a test guards them, and the guide explains why both are needed. React reports the mismatch in development
- **Residual risk**: An existing app can wire it incompletely by hand. The result is cosmetic and no worse than today

#### Token name equals a color name
- **Scenario**: An app registers `text: ['primary']`. `text-primary` stops replacing other text colors throughout the UI.
- **Severity**: Medium
- **Affected area**: All text colors with that name in that app
- **Mitigation**: Documented rule and a `ds:check` finding
- **Residual risk**: Apps that do not run `ds:check` can still do it. Removing the name restores the behavior

#### CSS and registration drift apart
- **Scenario**: A developer adds a token to the stylesheet and forgets the registration.
- **Severity**: Low
- **Affected area**: The new token only
- **Mitigation**: The Phase 3 rule
- **Residual risk**: Tokens declared outside `theme-tokens.css` are not checked

#### Regression for apps that register nothing
- **Scenario**: The refactoring of `cn()` changes the framework configuration and shifts styles across the UI.
- **Severity**: High
- **Affected area**: Every primitive
- **Mitigation**: The framework configuration is moved unchanged, and the existing merge tests must pass without edits
- **Residual risk**: Low

#### tailwind-merge major upgrade
- **Scenario**: A new major renames its theme keys.
- **Severity**: Low
- **Affected area**: `createClassMerger`
- **Mitigation**: The mapping lives in one function, and the unit tests cover each namespace
- **Residual risk**: None for apps, because the public names are ours

Tenant isolation: the registry never contains tenant or user data, and every tenant served by a process shares the app's theme. There are no write operations, migrations, queues or external calls.

## Final Compliance Report — 2026-12-27

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `.ai/specs/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/ui/AGENTS.md`
- `packages/create-app/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| `packages/shared/AGENTS.md` | No domain logic, no imports from domain packages | Compliant | Theme names only |
| `packages/shared/AGENTS.md` | Ask before adding a shared public type that becomes a cross-package contract | Pending | Q1 and Q3 |
| `packages/shared/AGENTS.md` | Use `createLogger` for diagnostics | Compliant | Invalid-name warning |
| `packages/create-app/AGENTS.md` | Sync `src/app/**` changes with the template | Compliant | Phase 2, step 3 |
| root `AGENTS.md`, Design System Rules | No arbitrary values | Compliant | Named tokens replace them |
| `BACKWARD_COMPATIBILITY.md` | Contract changes are additive and have a migration section | Compliant | See above |
| root `AGENTS.md` | Tenant scoping, commands, API routes, encryption, i18n | N/A | No data, routes or user-facing text |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | One type for both |
| API contracts match UI/UX section | Pass | No new UI |
| Risks cover all write operations | N/A | None |
| Commands defined for all mutations | N/A | None |
| Cache strategy covers all read APIs | N/A | The merger cache is rebuilt with the merger |

### Verdict

Ready for maintainer review. Implementation starts after Q1 to Q5 are answered.

## Changelog

### 2026-12-27
- Initial specification (#13339).
