---
pr: 12128
spec: .ai/specs/2026-12-10-publish-type-declarations.md
---

## Packages publish `.d.ts` declarations (#12128)

**Additive, no runtime or database change.** Every open-source `@open-mercato/*` package now ships declarations in `dist/` next to the JavaScript, and the `types` condition of each `exports`/`imports` entry (plus top-level `types` where present) points at them instead of at `src`. Spec: `.ai/specs/2026-12-10-publish-type-declarations.md`.

- **Standalone apps:** nothing to change. `tsc --noEmit` and the type-check step of `next build` read the declarations, which `skipLibCheck` skips, instead of checking framework sources as app code, so they need less time and memory, and errors inside framework sources (for example an optional dependency the app does not install) no longer appear in the app. Import paths and the runtime files they load are unchanged, and `src` is still published. Apps that worked around this with their own declaration emit or tsconfig `paths` can drop the workaround.
- **Do not set the `@open-mercato/source` condition in an app.** It is the monorepo's way to keep reading sources (`customConditions` in `tsconfig.base.json`) and maps to `.ts` files that rely on the monorepo's generated files and dependencies.
- **Type-level:** `emptyStateIllustrations` (`@open-mercato/ui/primitives/empty-state-illustration`) is typed as a readonly array of its entry union instead of a fixed tuple; `EmptyStateIllustrationKind` is unchanged.
- `@open-mercato/enterprise` and the `@open-mercato/enterprise-*` packages still resolve `types` from their sources for now.
