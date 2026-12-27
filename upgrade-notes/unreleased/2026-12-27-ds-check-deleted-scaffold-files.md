---
pr: 14591
---

## `ds:check` accepts ignore entries for deleted scaffold files (#14591)

No database migration.

- In standalone apps `yarn ds:check` failed with `[stale]` lines after an app deleted a scaffold file listed in `.ds-check-ignore`, for example the `example` module. Such entries are now printed as a notice and returned as `missingFileIgnores` in the `--json` output; the exit code stays `0`. Entries that match nothing in an existing file still fail the check.
- Existing apps: copy `scripts/ds-check.mjs` from the template. Merge `.ds-check-ignore` instead of copying it when the app changed or removed scaffold files.
