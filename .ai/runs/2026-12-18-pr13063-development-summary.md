# PR #13063 development summary correction

## Goal

Restore the intentional development login credential summary requested by the maintainer. The base already hides the production owner password but prints distinct derived admin/employee passwords. Keep the PR's production derived-password protection, integration marker and command/error sanitization. No account-generation, CLI execution or database behavior changes.

## Progress

- [x] 1.1 Compare base behavior and add real-CLI environment regression cases.
- [x] 1.2 Restore non-production summary values and align specification/migration documentation.
- [x] 1.3 Run focused validation and independent diff review; publish the correction on the same PR — 1c44de5c39
- [x] Post-review fix: keep diagnostic redaction consistent across combined credential sources — 157daab775

## Validation

Runner: local. Reused installed third-party dependencies and linked worktree-local workspace packages. Initial regression checks used temporary source aliases while workspace builds were unavailable; the final run passed with the repository's normal Jest configuration. Before the fix, three new development summary scenarios failed; integration scenarios passed. After the fix, all 260 tests in mercato, cli-output and init-secrets passed. All 13 first-run shell-script tests, the lesson catalog validator and `git diff --check` also pass. Independent focused diff review found no actionable correctness issues. `yarn build:packages` passes (134 tasks); `yarn generate` passes. The full configured monorepo gate has not completed.

## Limits

This correction does not supply the pending independent compatibility waiver or human installation QA for the original PR. No merge is requested.
