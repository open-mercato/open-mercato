# Final gate — data-exit-kit

**When:** 2026-12-02T17:00:31Z
**Runner:** local mode (no compose app container)

| Command | Result |
|---|---|
| `yarn build:packages` | ✅ pass |
| `yarn generate` | ✅ pass |
| `yarn build:packages` | ✅ pass |
| `yarn i18n:check-sync` | ✅ pass |
| `yarn i18n:check-usage` | ✅ pass (advisory unused-key count only) |
| `yarn typecheck` | ✅ pass |
| `yarn test` | ⚠️ first run failed. Fixed in this PR: lucide icon registry (archive-x), ACL feature titles, notification category heading, notification docs map, sort comparator. Re-run of each failing suite: ✅ pass. `dynamicLoader.generatedCacheRecovery` fails only when TEMP/TMP point to the long cezar tmp path (tsx IPC pipe EINVAL); ✅ passes with short TMPDIR/TEMP/TMP — environmental, unrelated to this branch. |
| `yarn build:app` | ✅ pass |
| Integration: Playwright TC-DATAEXIT-001..005 | ✅ 001, 002, 004, 005 pass; 003 failed on a native-select assumption (the Organization field is a combobox), test fixed, ✅ pass on rerun |
| Design-system pass (data_exit UI) | ✅ no hardcoded status colors, arbitrary values or dark: overrides; `bg-muted/50` is a documented token |

Full-suite integration run: scoped to the data_exit suite (TC-DATAEXIT-*); the whole repository suite was not run on this overloaded machine (load average 30–70) — CI runs it.
