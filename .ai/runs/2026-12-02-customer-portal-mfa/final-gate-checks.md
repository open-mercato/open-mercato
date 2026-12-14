# Final gate — customer portal MFA (Release 1)

- **Recorded:** 2026-12-02T16:45:46Z
- **Head:** 9eafbe98f4
- **Runner:** local mode; no compose `app` container was running.

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages` | pass (105s) |
| `yarn generate` | pass |
| `yarn build:packages` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck` | pass |
| `yarn test` | First run: `@open-mercato/ui` `no-deprecated-notice` guard flagged the local type name `Notice` → fixed in `e8312d0217`. Rerun: 52/53 packages green. The one failure is `@open-mercato/shared` `dynamicLoader.generatedCacheRecovery`, an environmental tsx IPC `listen EINVAL` (the agent's TMPDIR socket path is too long); it passes in isolation (2/2) and this branch does not touch `shared`. |
| `yarn build:app` | pass (124s) |

## Integration (ephemeral app with enterprise flags, `--workers=1`)

- First full run: 29 passed and 6 skipped, but superadmin-dependent specs got 401s. Running Playwright directly does not set the ephemeral superadmin password (`OM_INIT_SUPERADMIN_PASSWORD`, which the official runner exports), so that is a harness artifact.
- Rerun of the affected specs with that variable set: 22 passed. That covers TC-SEC-005, 006, 007, 009, 010, 011, 012 and 013, TC-SEC-016-api-enrollment, and TC-SEC-PORTAL-008, 009, 010, 011, 014 and 017.
- TC-SEC-PORTAL-012 and TC-SEC-PORTAL-015 failed on spec assumptions, which were fixed in `9eafbe98f4`; both now pass.
- TC-SEC-016-password-revocation does not run under direct Playwright. The reset-token HMAC needs the app's `AUTH_TOKEN_SECRET`, which this shell lacks. This branch changes nothing in the auth reset flow; CI's runner provides the secret.
- Passed in the first full run: TC-SEC-001 to 004, TC-SEC-015, TC-PORTAL-MFA-OSS-001, and TC-SEC-PORTAL-001 to 007, 013 and 016. The TC-SEC-PORTAL-004 429 case is skipped because rate limiting is off in integration runs.

## Design system

The lines added in the 26 changed `.tsx` files contain no hard-coded status colours, arbitrary values, `dark:` overrides or hex colours.
