# Patch semver for Dependabot alert 629

<!-- security-source:dependabot:629 -->
<!-- security-fingerprint:GHSA-rfgr-cjwv-66j6:npm:semver:yarn.lock -->

## Goal

Remove installed versions affected by GHSA-rfgr-cjwv-66j6 from the root Yarn dependency graph.

## Scope

- Raise existing direct semver 7 minimums to 7.8.6. Refresh semver 6 within its existing range to 6.3.2 and use Yarn to regenerate the lockfile.
- Prefer compatible parent releases. Use descriptor-specific resolutions for older pins where parent changes are unavailable or would expand the dependency update.
- Mirror the app minimum in the scaffold template to maintain dependency parity. The template lockfile contains only its workspace placeholder.

## Implementation plan

1. Update affected descriptors and confirm every pinned and installed copy is outside the advisory ranges.
2. Exercise ordinary range and version parsing and run the ordered validation gate. Request full CI for integration coverage.
3. Obtain independent review on the final head and record the disposition.

## Risks

BullMQ and Cucumber pin semver exactly, and Stryker 9 restricts it to the 7.7 minor line. Check that the selected patch works under those consumers and retains major-version boundaries. The patched 6 and 7 releases were published on November 2, 2026, and satisfy Yarn's five-day package-age gate.

## Verification

- Main `cd69e04037` contains affected semver versions 6.3.1, 7.7.4 and 7.8.5. The updated root lockfile and installed tree contain only 6.3.2 and 7.8.6. Both focused security tests passed. A standalone scaffold emitted the `^7.8.6` minimum and the five-day Yarn age gate.
- The full nine-command gate passed in order with local Yarn 4.17.1. The first run exposed a template pin mismatch, missing host `unzip`, and the default app-build heap limit. The rerun used the mirrored pin, task-local Ubuntu Info-ZIP, and the repository's 12 GiB CI heap setting for the app build. All 124 test tasks passed. The app build passed directly and replayed the successful cache entry at the end of the gate.
- `ci-full` requests hosted integration coverage. GitHub CI starts full validation when the draft is marked ready.

- Independent review `877c2b56` approved `85d035a3c2` with no actionable findings. It independently verified the advisory ranges, all 12 installed locations, normal usage through key consumers, and the template and age-gate checks.

## Progress
PR: #12713

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dependency remediation

- [x] 1.1 Resolve and verify patched semver versions — d628690edc, 1438be0d59

### Phase 2: Validation and review

- [x] 2.1 Run the ordered validation gate and request full CI — ffcdd54d81
- [x] 2.2 Record independent review and PR disposition — 85d035a3c2
