---
pr: 4306
---

## New `theme.css` brand-override convention (additive, opt-in)

Freshly scaffolded standalone apps now include a user-owned `src/app/theme.css` (imported in `layout.tsx` directly after `globals.css`) as the supported place for brand token overrides, plus a new `mercato theme init` CLI command that generates a WCAG-validated theme from a brand primary. Nothing breaks without it: apps scaffolded before this release simply do not have the file.

Contributor action (optional, only if you want the convention in a pre-existing standalone app):

- Run `yarn mercato theme init --primary "#your-brand-hex"` — it writes `src/app/theme.css` and inserts the `import './theme.css'` line after the `import './globals.css'` anchor in `src/app/layout.tsx` (or prints the exact line to add when your layout is customized).
- Or add the two lines by hand: create an empty `src/app/theme.css` and import it in `layout.tsx` after `globals.css`.
- `theme.css` is yours: framework upgrades and `om-auto-upgrade-*` migrations never rewrite it. See the "Brand your app" docs page for the safe-token contract.
