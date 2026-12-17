# Execution Plan: Consolidate Dependency Updates (#11824, #12497, #12713)

Engine: om-auto-create-pr (steps: 6, --loop: no)

## Goal

Consolidate the three remaining dependency/package-bump open PRs that still apply against `main` (#11824, #12497, #12713) into a single clean PR with one consistent `yarn.lock`, preserving `Co-authored-by` attribution for all original authors (`@wladku`, Maciej Dudziak, and `open-mercato-maintenance[bot]`), and verify via validation gate, `om-auto-review-pr --autofix`, and `om-auto-qa-pr`.

(Note: PR #11641 targeting `dompurify@3.5.0` was closed as obsolete because `main` already resolves `dompurify@3.5.1`.)

## Scope

- **Firebase Admin SDK upgrade (from #11824, Closes #11791)**:
  - `packages/channel-fcm/package.json`: `"firebase-admin": "^13.0.2"` → `"^14.5.1"` (removes vulnerable `uuid`, GHSA-w5hq-g745-h8pq).
- **Declared runtime dependencies in `@open-mercato/shared` and `@open-mercato/ui` (from #12497 by `@wladku`)**:
  - `packages/shared/package.json`: declare `clsx` (`^2.1.1`) and `tailwind-merge` (`^3.6.0`).
  - `packages/ui/package.json`: declare `@radix-ui/react-checkbox` (`^1.3.11`), `@radix-ui/react-label` (`^2.1.15`), `@radix-ui/react-slot` (`^1.3.3`), `class-variance-authority` (`^0.7.1`), `lucide-react` (`^1.34.0`).
- **Patched `semver` resolutions & security test (from #12713, Dependabot #629 / GHSA-rfgr-cjwv-66j6)**:
  - Raise `"semver": "^7.8.5"` → `"^7.8.6"` in root `package.json`, `apps/mercato/package.json`, `packages/cli/package.json`, `packages/core/package.json`, `packages/upgrade-actions/package.json`, and `packages/create-app/template/package.json.template`.
  - Add resolutions `"semver@npm:7.8.5": "7.8.6"` and `"semver@npm:~7.7.0": "7.8.6"` in root `package.json`.
  - Add `scripts/__tests__/semver-security.test.mjs`.
- **Single regenerated `yarn.lock`** covering all three changes cleanly.
- **Release-line backport**: include `backport release/v0.10.x` label (addressing review feedback on #12713 and preserving #11824's backport label).

## Implementation Plan

### Phase 1: Apply dependency updates with author attribution

1.1 Apply #11824 (`firebase-admin` `^14.5.1` in `packages/channel-fcm/package.json`) with attribution.
1.2 Apply #12497 (declared runtime dependencies in `packages/shared` and `packages/ui`) with attribution for `@wladku`.
1.3 Apply #12713 (`semver` `^7.8.6`, resolutions, template mirror, and `scripts/__tests__/semver-security.test.mjs`) with attribution.

### Phase 2: Lockfile refresh & validation

2.1 Regenerate `yarn.lock` via `yarn install` and run targeted FCM, semver security, and template sync checks.
2.2 Run the configured validation gate (`validation.commands`).

### Phase 3: PR lifecycle, review & QA

3.1 Refresh PR body, normalize labels (including `backport release/v0.10.x`), close superseded PRs #11824, #12497, #12713, and run `om-auto-review-pr --autofix`.
3.2 Run `om-auto-qa-pr` verification and finalize PR.

## Risks

- `firebase-admin` 13 → 14 is a major bump; verify `@open-mercato/channel-fcm` builds and passes all adapter tests.
- Yarn `npmMinimalAgeGate` (5 days) must remain satisfied for all resolved packages.

## Progress
PR: #12770

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Apply dependency updates with author attribution

- [x] 1.1 Apply #11824 firebase-admin ^14.5.1 upgrade in packages/channel-fcm — fac25d178d
- [x] 1.2 Apply #12497 runtime dependencies in packages/shared and packages/ui — c1ff405939
- [x] 1.3 Apply #12713 semver ^7.8.6 bump, resolutions, template mirror, and security test — 8e9b3c2d04

### Phase 2: Lockfile refresh & validation

- [x] 2.1 Regenerate yarn.lock and run targeted FCM, semver security, and template checks — 81b300550e
- [x] 2.2 Run configured validation gate — 81b300550e

### Phase 3: PR lifecycle, review & QA

- [x] 3.1 Refresh PR body, normalize labels, close #11824/#12497/#12713, and run om-auto-review-pr --autofix — completed (autofix 6da17c7063)
- [x] 3.2 Run om-auto-qa-pr verification and finalize PR — PASS (4/4)
