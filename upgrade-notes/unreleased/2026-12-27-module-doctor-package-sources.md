---
pr: 14590
---

## `module doctor` reads the sources of installed packages (#14590)

No database migration and no app change.

- In standalone apps `yarn mercato module doctor` analyzed the compiled `dist/modules` of installed packages, where it could not see backend pages, ACL features, DI tokens or capability labels. It now reads the `src/modules` directory that the packages ship and falls back to `dist/modules` when a package has no sources.
- `--strict` reports fewer false `dangling`, `undeclared-or-upstream` and `missing-contributions` findings. Undeclared references that the compiled output hid can appear for the first time.
- The `file` and `line` of findings in packages now point to `src` instead of `dist`. Update any script that filters the `--json` output by a `dist` path.
