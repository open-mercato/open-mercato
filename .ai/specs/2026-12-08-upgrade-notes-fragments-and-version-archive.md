# Upgrade Notes Fragments and Version Archive

Extends: .ai/specs/2026-08-01-release-upgrade-companion-automation.md

## 📝 TLDR

Replace direct per-PR edits to `UPGRADE_NOTES.md` with per-PR fragment files under `upgrade-notes/unreleased/` (for upgrade notes) and `upgrade-notes/compatibility-records/` (for permanent compatibility change records), assembled at release time into versioned files under `upgrade-notes/versions/` while keeping root `UPGRADE_NOTES.md` as a compact index. All 11 shipped windows (`0.4.10` through `0.9.0 → 0.10.0`) are archived immediately, and all existing unreleased entries (lines `1–1818` and `7966–8158`) are preserved as a single bootstrap window until the next minor release.

## 📝 Problem Statement

1. **Severe merge-conflict hotspot:** Over the last 60 days, `UPGRADE_NOTES.md` was modified in 236 of 1,805 commits (~13.1%, ~4 commits/day), almost always inserting at the top of the file (lines `2–3`) or at the bottom (`## Compatibility change records`, lines `8161+`). Parallel PRs and autonomous agent runs routinely conflict on it.
2. **Unbounded file growth:** `UPGRADE_NOTES.md` has grown to 8,537 lines (~853 KB), with ~1,818 unreleased lines at the top plus ~192 unreleased lines at `7966–8158` added since `0.9.0 → 0.10.0 (2026-11-23)`. This wastes agent context and buries current changes under historical releases.
3. **Coupled release, guard, and skill tooling:** Release scripts ([`scripts/release-line.mts`](scripts/release-line.mts), [`scripts/lib/release-line.mts`](scripts/lib/release-line.mts)), skills ([`.ai/skills/om-auto-update-changelog/SKILL.md`](.ai/skills/om-auto-update-changelog/SKILL.md), `.ai/skills/om-pre-implement-spec/SKILL.md`, `.ai/skills/om-refresh-standalone-harness/references/range-classification.md`), and tests ([`packages/create-app/src/lib/release-upgrade-skill-contract.test.ts`](packages/create-app/src/lib/release-upgrade-skill-contract.test.ts), [`packages/cli/src/lib/__tests__/release-notes-retired.test.ts`](packages/cli/src/lib/__tests__/release-notes-retired.test.ts)) currently expect `UPGRADE_NOTES.md` to contain all `## <from> → <to> (...)` sections inline.

## 📝 Proposed Solution

### 1. Directory & File Layout

```text
UPGRADE_NOTES.md                                  # Compact index: convention, preamble, template, links to unreleased/, versions/, compatibility-records/
upgrade-notes/
  unreleased/
    0000-bootstrap-from-0.10.0.md                 # Existing unreleased entries (lines 1-1818 + 7966-8158) until next minor release
    2026-12-08-example-change.md                  # Per-PR upgrade-note fragments (deleted on minor release)
  versions/
    0.4.10-to-0.5.0.md                            # All 11 shipped windows (0.4.10->0.5.0 through 0.9.0->0.10.0)
    ...
    0.9.0-to-0.10.0.md
  compatibility-records/
    0000-legacy-records.md                        # Existing Compatibility change records (lines 8161-8537) with preserved <a id="..."> anchors
    2026-12-08-example-contract-change.md         # Permanent per-PR compatibility record (never deleted at release)
```

Why separate `upgrade-notes/compatibility-records/` from `upgrade-notes/unreleased/`?
- `BACKWARD_COMPATIBILITY.md` (`## Change Records` and `Emergency Security Exception` entries) must link to a **stable, permanent path at PR time**. Putting compatibility records in `unreleased/` and deleting them at release would create dangling links in `BACKWARD_COMPATIBILITY.md`. Permanent per-PR files in `upgrade-notes/compatibility-records/` eliminate both merge conflicts and release-time link rewrites.

### 2. Fragment Format & Heading Rules

- **Upgrade-note fragment (`upgrade-notes/unreleased/{YYYY-MM-DD}-{kebab-case-slug}.md`):**
  ```markdown
  ---
  pr: 12345          # optional until known
  spec: .ai/specs/2026-12-08-example.md # optional
  ---

  ## Short descriptive title (#12345)

  ...upgrade instructions / operator & module-author notes...
  ```
- **Heading-level normalization at release:** Compiled version files (`upgrade-notes/versions/<from>-to-<version>.md`) start with `# Upgrade Notes: <from> → <version>` followed by `## <from> → <version> (<date-or-unreleased>)` (matching `UPGRADE_WINDOW` in `scripts/lib/release-line.mts`). During assembly, fragment `##` headings are demoted by one level (`##` → `###`, `###` → `####`, skipping fenced code blocks) so the window heading remains the sole `## <from> → <version> (...)` heading in the file.
- **Compatibility record (`upgrade-notes/compatibility-records/{YYYY-MM-DD}-{kebab-case-slug}.md`):** Standard Markdown with a `## <Title> (<YYYY-MM-DD>)` heading and `<a id="..."></a>` anchor if referenced, linked directly from `BACKWARD_COMPATIBILITY.md`.

### 3. Bootstrap & Inventory of Existing `UPGRADE_NOTES.md`

Every line of the current 8,537-line `UPGRADE_NOTES.md` is accounted for:
- **Lines `1–1818`** (recent unreleased entries) + **Lines `7966–8158`** (18 unreleased entries currently at the bottom of the file): moved into `upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md`.
- **Lines `1819–1839`** (`Open Mercato 0.5.0 is our biggest release so far...` preamble) and **Lines `7939–7964`** (`## Template for future entries`): preserved in root `UPGRADE_NOTES.md` (or referenced from it).
- **Lines `1841–7938`** (11 shipped windows: `0.4.10 → 0.5.0`, `0.5.0 → 0.6.0`, `0.6.0 → 0.6.1`, `0.6.1 → 0.6.2`, `0.6.3 → 0.6.4`, `0.6.5 → 0.6.6`, `0.6.6 → 0.6.7`, `0.6.7 → 0.7.0`, `0.7.0 → 0.8.0`, `0.8.0 → 0.9.0`, `0.9.0 → 0.10.0`): extracted verbatim into `upgrade-notes/versions/<from>-to-<to>.md`.
- **Lines `8161–8537`** (`## Compatibility change records`): moved into `upgrade-notes/compatibility-records/0000-legacy-records.md` with all `<a id="..."></a>` anchors intact.

### 4. Release-Time Assembly & Tooling Contracts

1. **`om-auto-update-changelog` (`.ai/skills/om-auto-update-changelog/SKILL.md`):**
   - Collects all files in `upgrade-notes/unreleased/` (excluding `.gitkeep` if any).
   - If non-empty: compiles them into `upgrade-notes/versions/<from>-to-<version>.md` with heading `## <from> → <version> (<date>)` (or `(unreleased)` when drafting ahead of `release-cut.yml`, stamped to `(<date>)` by `release-line.mts`), demoting fragment headings (`##` → `###`), grouping multi-phase entries where appropriate.
   - Updates the version table in root `UPGRADE_NOTES.md`, generates/verifies `om-auto-upgrade-<from>-to-<version>` from `upgrade-notes/versions/<from>-to-<version>.md`, redirects links to consumed fragments to their entries in the archive, and deletes consumed files from `upgrade-notes/unreleased/`.
   - Expanded PR allow-list explicitly permits creating/updating `upgrade-notes/versions/**`, updating `UPGRADE_NOTES.md`, deleting consumed files under `upgrade-notes/unreleased/**`, and updating links to the consumed fragments in their existing documents.
2. **`scripts/release-line.mts` & `scripts/lib/release-line.mts`:**
   - `stampMinorUpgradeWindow(version, tags, date)` (used by `prepare`) and `announce()` (lines `469–476`, reading/updating `trunkSha` on `main`) operate on `upgrade-notes/versions/${from}-to-${version}.md` instead of monolithic `UPGRADE_NOTES.md`.
   - `cut --at green/YYYY-MM-DD` cuts from the green commit's tree as-is; any `upgrade-notes/versions/<from>-to-<version>.md` and companion skill must already be present on `main` at that commit (matching existing `CONTRIBUTING.md` release-cut rules).
3. **Existing Contract & Guard Tests:**
   - `packages/cli/src/lib/__tests__/release-notes-retired.test.ts` (run by `yarn test:repo-wide-guards`): updated to assert the retired `MODULE_FACTS_ALLOWLIST` / `per-module standalone AI guides` notes exist in `upgrade-notes/versions/0.6.5-to-0.6.6.md`.
   - `packages/create-app/src/lib/release-upgrade-skill-contract.test.ts`: updated to validate `upgrade-notes/versions/<from>-to-<to>.md` for the latest minor release in `CHANGELOG.md` alongside the updated `om-auto-update-changelog` assertions.
   - `packages/create-app/src/lib/compatibility-context-budget.test.ts`: verified that `BACKWARD_COMPATIBILITY.md` link updates stay within existing byte caps.

### 5. CI Fragment Guard & Comprehensive Skill/Doc Audit

- **CI PR guard (`scripts/check-upgrade-notes-fragments.mjs` + `scripts/__tests__/check-upgrade-notes-fragments.test.mjs`):**
  - Wired into `.github/workflows/ci.yml` (on `pull_request`).
  - **Rejects** direct PR edits to `UPGRADE_NOTES.md`, `upgrade-notes/versions/**`, and `upgrade-notes/compatibility-records/0000-legacy-records.md` unless the PR author is trusted release automation, the PR targets a release line from the same repository, or a core maintainer listed on the base commit opens the PR to `main` from a same-repository `release/prepare-v<version>` branch. Pull request titles and diff contents do not grant the exemption.
  - **Validates** any added/modified files in `upgrade-notes/unreleased/*.md` (filename matches `^\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$` or `^0000-bootstrap-`, valid optional YAML frontmatter, at least one `## ` heading and non-empty body) and `upgrade-notes/compatibility-records/*.md` (valid filename and `## ` heading).
- **CI scope (`scripts/__tests__/resolve-ci-scope.test.ts`):** Ensure `upgrade-notes/**` stays in the `code` / scripts-tested lane (not `docsOnly`) so `test:scripts` and the fragment guard always run when `upgrade-notes/` changes.
- **Full link & skill audit:**
  - `BACKWARD_COMPATIBILITY.md`: update all ~40+ `UPGRADE_NOTES.md#<anchor>` links (lines `5–7`, `361–381`, `385–628`) to `upgrade-notes/compatibility-records/0000-legacy-records.md#<anchor>` or `upgrade-notes/versions/<from>-to-<to>.md#<anchor>` / `upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md#<anchor>`.
  - `AGENTS.md` (keeping within `yarn agents:check-budget`), `.ai/review-checklist.md`, `CONTRIBUTING.md` (lines `261–266`, `305`), `.ai/skills/README.md` (lines `232–237`).
  - `apps/docs/docs/framework/{security/rate-limiting.mdx,workflows/extending.mdx,modules/integrations-oauth-grants.mdx,modules/devices.mdx}`.
  - `apps/mercato/.env.example` and `packages/create-app/template/.env.example` (run `yarn template:sync:fix` / verify `template:sync`).
  - `.ai/skills/om-auto-update-changelog/SKILL.md`, `.ai/skills/om-pre-implement-spec/SKILL.md`, `.ai/skills/om-refresh-standalone-harness/references/range-classification.md`, and `.ai/skills/om-auto-upgrade-*/SKILL.md` + `packages/create-app/agentic/shared/ai/skills/om-auto-upgrade-*/SKILL.md`.

## 📝 Edge Cases & Failure Scenarios

1. **Patch releases (`release/vX.Y.x`):** Do not consume `upgrade-notes/unreleased/` on `main` and do not require an upgrade window (preserving `isMinorRelease` in `scripts/release-line.mts`).
2. **Release with zero upgrade-note fragments:** If `upgrade-notes/unreleased/` is empty, `om-auto-update-changelog` runs the changelog-only workflow (no empty `upgrade-notes/versions/*.md` or dummy companion skill).
3. **Amending an already-merged unreleased fragment:** Follow-up PRs edit the existing file in `upgrade-notes/unreleased/` directly instead of creating a duplicate.
4. **Fenced code blocks in fragments:** Heading demotion (`##` → `###`) skips lines inside ` ``` ` / `~~~` fenced code blocks so SQL/Markdown examples are never corrupted.

## 📝 Risks & Impact Review

| Scenario | Severity | Affected area | Mitigation | Residual risk |
|---|---|---|---|---|
| Existing CI tests fail when `UPGRADE_NOTES.md` is slimmed | Critical | `release-notes-retired.test.ts`, `release-upgrade-skill-contract.test.ts` | Ship archive split and test/tooling updates together in Phase 1 | Low |
| Data loss of lines `7966–8158` or `1819–1839` during split | High | `UPGRADE_NOTES.md` history | Automated line-count/section-count parity verification during Phase 1 | Low |
| Spoofed release exemption in CI fragment guard | Medium | `scripts/check-upgrade-notes-fragments.mjs` | Gate exemption on trusted actor/branch, not diff or PR title | Low |
| Broken cross-repo links from `BACKWARD_COMPATIBILITY.md` or `apps/docs` | Medium | Docs & `create-app` context budget | Update all ~40+ links in Phase 1/2 and run `compatibility-context-budget.test.ts` | Low |

## 📋 Phasing

- **Phase 1 — Core Split, Release Tooling & Contract Tests (atomic, ships together):** Archive all 11 shipped windows into `upgrade-notes/versions/`, move compatibility records into `upgrade-notes/compatibility-records/0000-legacy-records.md`, move all unreleased entries (`1–1818` + `7966–8158`) into `upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md`, slim `UPGRADE_NOTES.md` to an index, update `scripts/release-line.mts` (`prepare` + `announce`), `.ai/skills/om-auto-update-changelog/SKILL.md`, `BACKWARD_COMPATIBILITY.md` links, and both contract tests (`release-notes-retired.test.ts`, `release-upgrade-skill-contract.test.ts`).
- **Phase 2 — CI Fragment Guard & Full Skill/Doc Audit:** Add `scripts/check-upgrade-notes-fragments.mjs` + tests + `.github/workflows/ci.yml` step, and update all remaining skills, docs, `.env.example` files, and `resolve-ci-scope.test.ts`.

## 📋 Implementation Plan

### Phase 1: Core Split, Release Tooling & Contract Tests
1. **Extract shipped windows & records:** Create the 11 `upgrade-notes/versions/<from>-to-<to>.md` files (`0.4.10-to-0.5.0.md` through `0.9.0-to-0.10.0.md`), `upgrade-notes/compatibility-records/0000-legacy-records.md` (lines `8161–8537`), and `upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md` (lines `1–1818` + `7966–8158`).
2. **Slim `UPGRADE_NOTES.md` & update `BACKWARD_COMPATIBILITY.md` links:** Replace `UPGRADE_NOTES.md` with the compact index (preserving preamble `1819–1839` and template `7939–7964` or linking to them) and update all `UPGRADE_NOTES.md#...` links in `BACKWARD_COMPATIBILITY.md` to their new targets.
3. **Update `scripts/lib/release-line.mts`, `scripts/release-line.mts` (`prepare` + `announce`), and `scripts/__tests__/release-line.test.mts`:** Target `upgrade-notes/versions/${from}-to-${version}.md` and verify with `node --test scripts/__tests__/release-line.test.mts`.
4. **Update `.ai/skills/om-auto-update-changelog/SKILL.md` and contract tests:** Update fragment assembly rules (including heading demotion and `unreleased/**` deletion), update `packages/create-app/src/lib/release-upgrade-skill-contract.test.ts` and `packages/cli/src/lib/__tests__/release-notes-retired.test.ts`, and run `yarn workspace create-mercato-app test` + `yarn test:repo-wide-guards`.

### Phase 2: CI Fragment Guard & Full Skill/Doc Audit
5. **Implement `scripts/check-upgrade-notes-fragments.mjs` & tests:** Validate fragment filenames/frontmatter/headings, enforce non-release PR guard on `UPGRADE_NOTES.md` and `upgrade-notes/versions/**`, wire into `.github/workflows/ci.yml`, and check `scripts/__tests__/resolve-ci-scope.test.ts`.
6. **Audit and update skills, docs, and `.env.example`:** Update `AGENTS.md` (verify `yarn agents:check-budget`), `.ai/review-checklist.md`, `CONTRIBUTING.md`, `.ai/skills/README.md`, `.ai/skills/om-pre-implement-spec/SKILL.md`, `.ai/skills/om-refresh-standalone-harness/references/range-classification.md`, `om-auto-upgrade-*` skills (both `.ai/skills/` and `packages/create-app/agentic/shared/ai/skills/`), `apps/docs/docs/**` (4 files), and `apps/mercato/.env.example` + `packages/create-app/template/.env.example` (`yarn template:sync`).
7. **Run final verification:** `yarn agents:check-budget`, `node --test scripts/__tests__/release-line.test.mts`, `node --test scripts/__tests__/check-upgrade-notes-fragments.test.mjs`, `yarn workspace create-mercato-app test`, and `yarn test:repo-wide-guards`.
