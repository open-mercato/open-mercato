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

## Progress
PR: #12713

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Dependency remediation

- [x] 1.1 Resolve and verify patched semver versions — d628690edc, 1438be0d59

### Phase 2: Validation and review

- [ ] 2.1 Run the ordered validation gate and request full CI
- [ ] 2.2 Record independent review and PR disposition
