# Open Security Advisories, Dependabot, and CodeQL Remediation

## Goal

Resolve all open GitHub Dependabot alerts (#625, #626, #627, #629), open CodeQL code-scanning alerts (#248, #249, #284, #285), and open GitHub security advisories (`GHSA-7w58-wpvm-24pw`, `GHSA-v9xh-93v6-9qxw`, `GHSA-vcgm-vwq6-v4ff`, `GHSA-x54c-4fq6-q9rm`, `GHSA-2mrw-6pr3-c2p6`) — and verify the already-landed remediations for `GHSA-w32x-583w-gx4c` and `GHSA-2hw3-grpq-p8rx` — in a single verified public pull request.

## Scope

- **Dependabot (4 open alerts):**
  - `#629` (`semver` < 7.8.6 / < 6.3.2, `GHSA-rfgr-cjwv-66j6` / `CVE-2026-137201`) — bump direct/template `semver` to `^7.8.6` and pin vulnerable ranges via Yarn resolutions (supersedes #12713).
  - `#625`, `#626`, `#627` (`css-what` < 8.1.0, `GHSA-9j36-46c5-8qff`, `GHSA-2xp8-p559-r942`, `GHSA-4x64-245j-54h4`) — upgrade resolved `css-what` to `8.1.0` and verify compatibility with `css-select`, `cheerio-select`, and `svgo`.
- **CodeQL (4 open alerts):**
  - `#284`, `#285` (`js/polynomial-redos`) in `packages/eslint-plugin-ds/rules/prefer-business-block.js` — replace backtracking regexes while preserving exact matching semantics (operator-authorized exception to touch this file strictly for the CodeQL ReDoS alerts; no DS rule semantics changed).
  - `#248`, `#249` (`js/incomplete-sanitization`) in `scripts/__tests__/money-check-new-code.test.mjs` — escape regex metacharacters including `\` cleanly.
- **Security Advisories (7 open — 5 requiring code changes, 2 verified already landed on `main`):**
  - `GHSA-2mrw-6pr3-c2p6`: Neutralize spreadsheet formulas after `;`, tab, CR, and LF in `packages/shared/src/lib/crud/exporters.ts`.
  - `GHSA-x54c-4fq6-q9rm`: Load generated API interceptors in CLI/MCP bootstrap (`packages/shared/src/lib/bootstrap/dynamicLoader.ts`) and skip incomplete filter conditions instead of truncating (`packages/shared/src/lib/query/advanced-filter.ts`).
  - `GHSA-vcgm-vwq6-v4ff`: Scope WMS inventory balance lookups, advisory lock keys, and catalog variant validation to tenant/organization (supersedes #12470).
  - `GHSA-7w58-wpvm-24pw`: Isolate Enterprise Data Exit archive storage to the shared, operator-controlled `data_exit` partition with upgrade notes.
  - `GHSA-v9xh-93v6-9qxw`: Fix encrypted-email demo account lookup and deactivation when `SELF_SERVICE_ONBOARDING_ENABLED` is enabled (supersedes #12712, resolving all four review findings from #12712).
  - `GHSA-w32x-583w-gx4c` and `GHSA-2hw3-grpq-p8rx`: Verify already-landed fixes from #11942 / #11511 on `main` and confirm test coverage.

### Non-goals

- Do not alter design-system governance policies, tokens, or lint rule semantics beyond eliminating the two CodeQL ReDoS patterns.
- Do not modify `external/official-modules` submodule pointers.
- Do not introduce database migrations where none are required.

## Implementation Plan

### Phase 1: Dependabot and CodeQL remediation

1.1 Upgrade `semver` and `css-what` to patched versions (`7.8.6`/`6.3.2` and `8.1.0`), verify consumer compatibility and resolution policy checks, and add dependency regression tests.
1.2 Eliminate CodeQL ReDoS alerts #284/#285 in `packages/eslint-plugin-ds/rules/prefer-business-block.js` and incomplete-sanitization alerts #248/#249 in `scripts/__tests__/money-check-new-code.test.mjs` with tests.

### Phase 2: Shared exporters and MCP API interceptors

2.1 Harden `neutralizeSpreadsheetFormula` in `packages/shared/src/lib/crud/exporters.ts` for semicolon/tab/newline formula injection (`GHSA-2mrw-6pr3-c2p6`) with unit tests.
2.2 Load `interceptors.generated` in `packages/shared/src/lib/bootstrap/dynamicLoader.ts` and skip incomplete conditions in `deserializeAdvancedFilter` (`packages/shared/src/lib/query/advanced-filter.ts`) (`GHSA-x54c-4fq6-q9rm`) with unit tests.

### Phase 3: WMS inventory balance scoping and Data Exit archive storage isolation

3.1 Scope WMS inventory balance lookups, advisory locks, and variant checks to tenant/organization (`GHSA-vcgm-vwq6-v4ff`) with unit and integration tests.
3.2 Bind Enterprise Data Exit archive storage to the shared `data_exit` partition (`GHSA-7w58-wpvm-24pw`) with regression tests and upgrade note.

### Phase 4: Encrypted demo account deactivation and already-landed advisory audit

4.1 Fix encrypted-email demo user deactivation and bootstrap classification across auth, CLI, starter, and Compose (`GHSA-v9xh-93v6-9qxw`), addressing all four review findings from #12712, with unit and PostgreSQL tests.
4.2 Verify `GHSA-w32x-583w-gx4c` and `GHSA-2hw3-grpq-p8rx` coverage on `main` and close any residual gaps if found.

### Phase 5: Validation, code review autofix, and browser QA

5.1 Run the full ordered validation gate, normalize PR body and labels, run `om-auto-review-pr --autofix`, and run `om-auto-qa-pr` with browser evidence.

## Risks

- `css-what` 6.2.2 → 8.1.0 crosses two major versions and switches `css-what` to Node >=20.19 ESM/types; we must verify `css-select`, `cheerio-select`, `cheerio`, and `svgo` runtime behavior and tests.
- Touching `packages/eslint-plugin-ds/rules/prefer-business-block.js` falls under `@zielivia` CODEOWNERS; keep changes strictly to ReDoS-safe regex/string checks with identical behavior.
- Demo user deactivation interacts with `SELF_SERVICE_ONBOARDING_ENABLED` in dev, starter, and integration-test harnesses; all review findings from #12712 must be verified with unit + PG tests.

## Progress

PR: #12769

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dependabot and CodeQL remediation

- [x] 1.1 Upgrade semver and css-what to patched versions with regression tests — 98dc2bcffb
- [x] 1.2 Fix CodeQL ReDoS alerts #284/#285 and incomplete-sanitization alerts #248/#249 — cdd1624270, 21c07405ff

### Phase 2: Shared exporters and MCP API interceptors

- [x] 2.1 Harden CSV formula neutralization for semicolon/tab/newline delimiters (GHSA-2mrw-6pr3-c2p6) — 495d933390
- [x] 2.2 Load API interceptors in CLI/MCP bootstrap and harden deserializeAdvancedFilter (GHSA-x54c-4fq6-q9rm) — db9fd13ffc

### Phase 3: WMS inventory balance scoping and Data Exit archive storage isolation

- [x] 3.1 Scope WMS inventory balance lookups, locks, and variant checks (GHSA-vcgm-vwq6-v4ff) — ebfafe4565
- [x] 3.2 Isolate Enterprise Data Exit archive storage to shared partition (GHSA-7w58-wpvm-24pw) — faa8177c71

### Phase 4: Encrypted demo account deactivation and already-landed advisory audit

- [x] 4.1 Fix encrypted-email demo account deactivation and bootstrap classification (GHSA-v9xh-93v6-9qxw) — 1607b5a9ac
- [x] 4.2 Verify GHSA-w32x-583w-gx4c and GHSA-2hw3-grpq-p8rx coverage on main — 1607b5a9ac (verified already landed via #11942 and #11511; 39 core + 31 ai-assistant tests green)

### Phase 5: Validation, code review autofix, and browser QA

- [x] 5.1 Run full validation gate, om-auto-review-pr --autofix, and om-auto-qa-pr — 37ec1bf121, 0374b8e45e (om-auto-qa-pr PASS: https://github.com/open-mercato/open-mercato/pull/12769#issuecomment-7773570262)
