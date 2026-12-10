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

## Re-run after merging main and the review fixes (2026-12-02T17:53:42Z, head 71b3db1e58)

| Command | Result |
|---|---|
| `yarn install` (main added @open-mercato/queue-provider-kit) | ✅ |
| `yarn build:packages`, `yarn generate` | ✅ pass |
| `yarn db:migrate` on the throwaway container only (new lease_id migration) | ✅ 1 migration applied |
| `yarn i18n:check-sync`, `yarn i18n:check-usage` | ✅ pass |
| `yarn typecheck` | ✅ pass |
| `yarn test --continue` | ✅ exit 0 (TEMP/TMP set to /tmp) |
| `yarn build:app` | ✅ pass |
| Playwright TC-DATAEXIT-001..005 | ✅ 5 passed |

## Review follow-up — 2026-12-06

Validation source was GitHub checks on the reviewed PR head and local Yarn on the unpublished repair. The repair branch incorporates current `main`.

- Package builds, module generation, application build, shared and enterprise typechecks, and targeted design-system lint passed.
- Data Exit Jest passed 151 tests with one optional PostgreSQL case skipped. The shared mutation-guard suite passed 16 tests, and all five CRM profile fallback tests cited in CI passed.
- All seven scoped Playwright cases passed on the isolated ephemeral app. The final rerun reused the built app after a test-only selector correction.

The integration runner recorded these statement counts. Each sample used two request containers and recorded zero schema probes.

| Request | Statements |
|---|---:|
| List runs | 20 |
| Run detail | 20 |
| Create scheduled run | 24 |
| Cancel run | 40 |
| Resume run | 46 |
| Warm dictionary estimate | 51 |
