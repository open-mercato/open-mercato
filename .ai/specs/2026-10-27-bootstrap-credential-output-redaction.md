# Bootstrap credential output redaction

## TLDR

Issue #7822: remove production bootstrap passwords from initialization output while preserving development credentials and redact secret-bearing module CLI options before logging. Keep account identifiers, command execution arguments, exit status and first-run container behavior.

## Overview & Problem Statement

Operators initializing an app can expose live administrator credentials to terminal capture, CI and container logs. The CLI success banner retains passwords solely to display them, the generic module dispatcher echoes unredacted options, and exception messages can repeat inputs. Both first-run container scripts forward success and failure output. This is distinct from predictable bootstrap defaults (#7809).

## Proposed Solution

Preserve non-production password presentation in the initialization banner and mask production credentials. Sanitize module argument logs and initialization/module exception messages using an internal CLI output helper. Verify successful and failed initialization output through both first-run script copies.

## Architecture

`packages/cli/src/lib/cli-output.ts` owns output-only sanitization. Credential suffixes are matched case-insensitively after normalizing hyphens/underscores, including versioned secrets; both `--option value` and `--option=value` are masked. Passwords, tokens, credentials, authorization/bearer values, common secret keys and database/Redis connection strings are covered. Token counts, token-cache durations and raw-token storage booleans are configuration values, not credential suffixes. Actual short, numeric or boolean credentials remain redacted. Known CLI/environment credentials and URI passwords are masked in dispatcher failures, including rotation JSON progress. The banner uses already-sanitized arguments plus URI-password masking, without globally replacing environment values. The original argument array goes unchanged to command handlers.

The exported `redactRailwayCliArgs` helper remains intentionally available with its existing behavior for downstream import compatibility. The framework dispatcher now uses the generic helper, while the Railway helper and its regression test preserve the older provider-specific import surface.

Initialization lists the same deduplicated account identifiers and a localized completion banner. Non-production summaries retain actual per-account passwords, including documented demo defaults and explicit overrides. Production keeps the translated owner marker from #10217 and masks derived admin/employee passwords as `****`. Integration-test mode always uses `[redacted]`, including in development. Before this change, production already hid the owner password but deliberately printed distinct generated or overridden derived passwords. The existing production password generator and environment overrides still supply credentials to setup, and the overrides are available to redact failures. Both first-run shell scripts forward CLI output and preserve marker and exit behavior.

## Data Models & API Contracts

No entity, schema, tenancy, authorization, encryption map, HTTP API, event, DI key or generated registry changes. No API/UI integration paths are affected. Account creation, password hashing, demo defaults and reset behavior remain owned by existing auth code. Third-party commands remain responsible for their own output; this change protects CLI-owned banners and failure diagnostics.

## Implementation & Validation

One phase, one confidentiality invariant: production initialization summaries and framework-owned command/error diagnostics must not reveal credential inputs. Non-production successful summaries intentionally display login credentials unless integration-test mode is enabled.

1. Mask production initialization passwords, preserve non-production summary credentials, and sanitize dispatcher arguments/errors in every environment.
2. Cover supplied/generated passwords, success/failure, split/equals/repeated options, unchanged execution inputs and URI credentials. Run captured real initialization output through both starter and generated-app first-run scripts, asserting exit status and marker state.
3. Document migration and run targeted CLI tests, boot-script tests and focused TypeScript checks. The full configured build/generate/i18n/typecheck/test/app-build gate remains required in CI when unavailable locally.

## Risks & Impact Review

| Scenario | Severity / area | Mitigation | Residual risk |
|---|---|---|---|
| Automation expects a stdout password | Medium / operators | Supply credentials through existing overrides or use password reset; disclose removal below | Existing log-scraping scripts must change |
| A module throws an error containing its secret input | High / CLI | Mask known CLI/environment credentials and URI passwords | Arbitrary third-party console output and transformed/encoded secret fragments remain the module's responsibility |
| A benign flag contains a sensitive name | Low / diagnostics | Redaction only changes logs; original execution args stay intact | Some non-secret diagnostic values can be masked |
| First-run success/failure changes marker state or exit code | Medium / deployment | Replay actual CLI output through both shell-script copies and retain existing recovery tests | Live Railway/production deployment is not exercised |

## Migration & Backward Compatibility

Production consumers that scrape derived account passwords from stdout must supply credentials through the existing environment variables or use the existing password-reset flow. No CLI command or flag is removed. The final spec records the security-output exception, operator migration and validation evidence.

The removed surface is plaintext production derived-account credential output: retaining it behind a bridge or toggle would keep the disclosure reachable. This is the narrow security exception to the deprecation protocol; no production output opt-in is retained. The existing non-production summary behavior is preserved; integration summaries remain redacted. The [compatibility record](../../upgrade-notes/compatibility-records/2026-10-27-bootstrap-credential-output-redaction.md) and [upgrade note](../../upgrade-notes/unreleased/2026-10-27-bootstrap-credential-output-redaction.md) document the client and operator migration. PR author [@haxiorz acknowledged the proposed waiver and migration](https://github.com/open-mercato/open-mercato/pull/8089#issuecomment-6505347774). Non-author core-team maintainer `@pkarw` approved the security exception on 2026-12-18 ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/13063#issuecomment-7846053751)). Personal QA remains required.

Operators should supply the existing `OM_INIT_SUPERADMIN_PASSWORD`, `OM_INIT_ADMIN_PASSWORD` and `OM_INIT_EMPLOYEE_PASSWORD` overrides from their secret manager when they need known initial credentials. If production derived passwords were generated without overrides, use the configured password-reset flow; no replacement secret file is created. Rotate bootstrap credentials that may already appear in retained logs and restrict/purge those logs according to retention policy. This patch cannot remove previously copied credentials.

## Final Compliance Report — 2026-10-29

Reviewed root `AGENTS.md`, `packages/cli/AGENTS.md`, `packages/create-app/AGENTS.md`, `.ai/specs/AGENTS.md` and `BACKWARD_COMPATIBILITY.md`. Package placement, unchanged execution arguments, scope isolation and self-contained test fixtures comply. Database/CRUD/mutation/cache/event/UI/design-system rules are inapplicable because their surfaces are unchanged. Both shell-script copies are exercised. The author acknowledgment and `@pkarw`'s non-author maintainer waiver approval (2026-12-18) are linked above. Personal QA remains required. Live deployment coverage is not claimed.

## Changelog

- 2026-10-27: Implemented #7822 output redaction and CLI/container regression coverage. Five real-call-site regression cases fail against the original CLI and pass with the fix. Targeted validation and independent review evidence are recorded in the implementation PR.
- 2026-10-28: Scoped credential matching to suffixes, preserved token configuration diagnostics and positional URI redaction, and covered the real dispatcher with benign environment values. Kept the exported Railway helper intentionally compatible.
- 2026-10-29: Recorded @haxiorz's explicit security-waiver and migration acknowledgment; independent review and QA gates remain in force.
- 2026-12-18: Carried the fix onto current `main` and reconciled the output with the production and integration-test markers. The independent waiver remains pending.

- 2026-12-18: Restored intentional non-production password display; limited summary hardening to production derived credentials and retained integration and diagnostic redaction.
- 2026-12-18: Recorded non-author core-team maintainer `@pkarw`'s Emergency Security Exception waiver (#7822, [acknowledgment](https://github.com/open-mercato/open-mercato/pull/13063#issuecomment-7846053751)).

### 2026-12-19 — v0.9 backport adaptation
- Preserved the existing table summary, command wrapper banners, bootstrap lifecycle and text rotation diagnostics. Masked production and integration-mode summary passwords, retained development credentials, and adapted regression coverage to those actual release contracts. Newer formatter, managed-bootstrap and structured rotation APIs are not introduced. Fresh release compatibility and personal QA assessment remain required.
