# Credential policy enforcement (#3821, PR #8582)

## TLDR
Enforce the configured shared password policy before storing supplied plaintext setup credentials and customer credentials. Preserve existing password hashes, login inputs, current-password verification, and trusted prehashed imports.

## Compatibility Decision
Maintainer Piotr Karwatka (@pkarw) approved the emergency security exception on 2026-11-13, acknowledging the qualifying policy-bypass vulnerability, client/operator migration and waiver of deprecation steps 1–3. [Approval record](https://github.com/open-mercato/open-mercato/pull/8582#issuecomment-6852843978). This decision does not approve QA, waive validation or authorize merging.

## Overview and Problem Statement
The existing setup service and customer credential schemas accept new passwords that fail the configured shared policy. A caller can create or replace a credential with a value prohibited by that policy. The existing PR closes those write paths; it does not rotate or invalidate stored credentials.

## Proposed Solution and Architecture
Use `buildPasswordSchema` before hashing or persistence in setup, validate explicit derived-account overrides, and use the shared schema for customer signup, invitation acceptance, password reset, password change, admin creation and admin reset. Keep the existing customer bounds of at least eight and at most 128 characters. Keep non-production disposable CLI demo bypasses and the trusted prehashed-import path. The init command leaves absent development derived-password overrides absent, so disposable defaults are not misclassified as explicit inputs. Production init generates policy-compliant derived credentials before forwarding them to setup. No data model, route name, ACL, event, dependency, or UI architecture changes.

## Migration & Backward Compatibility
**Emergency security exception approved by Piotr Karwatka (@pkarw) on 2026-11-13.** The production-bootstrap exception in `2026-11-06-production-bootstrap-credentials.md` explicitly excludes direct `auth setup` and customer API contracts and cannot be reused here.

Protected surfaces are direct production `auth setup` flags `--skip-password-policy`, `--skipPasswordPolicy`, `--allow-weak-password`, and `--allowWeakPassword`; plaintext `setupInitialTenant` inputs; explicit derived-account password overrides; and exported `signupSchema`, `passwordResetConfirmSchema`, `invitationAcceptSchema`, `passwordChangeSchema`, `adminCreateUserSchema`, and `adminResetPasswordSchema`, including the HTTP requests they validate.

Retaining acceptance of passwords prohibited by the configured policy retains the credential-policy bypass itself for the bridge window. The maintainer accepted this qualifying argument and the narrow scope listed above. No production flag or opt-in retains those vulnerable write paths. Deprecation steps 1–3 are waived for this scope only; migration disclosure ([upgrade note](../../upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md#credential-policy-enforcement-3821)) and the dated security-exception record ([legacy archive](../../upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md#credential-writes-2026-11-13-8582), relocated from `BACKWARD_COMPATIBILITY.md` in PR #12316) remain required and are included. Trusted prehashed imports and existing login verification retain their established semantics; they are not newly created plaintext credential bypasses.

Clients must submit passwords satisfying the configured policy on signup, invitation acceptance, customer create/reset/change requests, and direct plaintext setup calls, and handle validation errors without retrying the rejected password. Operators must supply compliant primary and derived-account passwords, remove production reliance on bypass aliases, and handle primary CLI validation exit code 2. Existing hashes and login remain valid; operators should review credentials previously created through a bypass and rotate them through normal authorized flows when appropriate. No automatic migration or rotation is performed.

## Validation Plan
Retain the six-schema unit matrix, setup/alias/derived-account regressions and request-handler rejection-before-mutation checks. The executable customer regression covers weak admin creation/reset/change rejection, retained login and compliant reset/login. Current-head runtime coverage still needs signup, invitation acceptance, reset-confirm, compliant change, denied scope, retry, CLI setup, English/Polish and mobile evidence. Required CI and personal QA remain merge gates.

## Supporting QA repairs (2026-11-14)

The admin reset validation headline uses a module translation key in all five locales before user lookup or mutation. Session-bound API and SSR authentication compare the verified, owner-and-scope-bound session row's existing `createdAt` Date with `sessionsRevokedAt`, retaining millisecond precision. Numeric JWT `iat` remains the fallback for legacy or unavailable creation metadata. The private session helpers retain the existing liveness query and fail closed on lookup failure. Public signatures, JWT/cookie shapes, TTLs, canonical user scope and RBAC behavior remain unchanged. Pre-reset sessions remain refused even with later refreshed JWT timestamps.

Request/cookie unit regressions cover same-second new sessions and pre-reset-session refusal; existing revoked/wrong-owner/wrong-scope/legacy and TypeScript compatibility cases remain. `TC-AUTH-3821-password-policy.spec.ts` adds ten independently provisioned rapid reset/login/profile cases and verifies each previous session is unauthorized. Each case follows the shared runner timeout without a per-test override. The original human compatibility decision is retained for its documented password-policy scope; these changes grant no current-head personal QA or CI approval.

## Responsive profile repair (2026-11-16)

Portal stat rows stack labels and values on narrow viewports, permit value wrapping and preserve desktop alignment. The minimum-width rule is applied through the existing className prop only to the three profile cards; the generic PortalCard implementation is unchanged from the base branch. PortalStatRow has only the profile consumer. Profile email and verification badges wrap within the card instead of clipping. Existing public component props, portal spots and data behavior remain unchanged. The self-contained browser regression `TC-AUTH-066-profile-responsive-layout.spec.ts` creates its own user, verifies long email/badge/date bounds at 320, 390, 768 and 1440 pixels, and cleans up the user. Runtime QA must also repeat the Polish weak-reset and ten rapid reset/login/revocation scenarios on the final head.

## Public form feedback and staff affordances (2026-11-16)

Signup maps password-policy errors to localized requirement guidance rather than claiming every password is shorter than eight characters. Invitation acceptance and reset confirmation distinguish the existing validation-error response from invalid/expired-token responses, retain the token, and permit a compliant retry. Existing API response shapes and server validation are unchanged. Component regressions cover the misleading-message cases and successful same-token retries. Profile role and feature counts interpolate translated strings in all five locales, covered by rendered heading tests. Staff security controls use ready backend feature grants and the shared wildcard matcher; view-only staff retain detail/session visibility while manage-only reset, reset-link and revoke controls are hidden. Exact, module-wildcard and global-wildcard grants retain those controls; server authorization is unchanged.

## Follow-up Reconciliation (#8601, 2026-12-22)

Issue [#8601](https://github.com/open-mercato/open-mercato/issues/8601) (filed from [PR #8582 review #6602363604](https://github.com/open-mercato/open-mercato/pull/8582#issuecomment-6602363604) / `#6602449111`) remained open after PR #8582 merged to `main` on 2026-12-01 (`282bc002defa018b0332ffe4b40a2952034a8d63`) because PR #8582 referenced `Closes #3821` without `#8601`. Verification on `main` confirms all repository-level #8601 requirements are satisfied without weakening security or restoring any production bypass:

- Specification with `Migration & Backward Compatibility`: this file.
- Emergency security exception: approved by Piotr Karwatka (`@pkarw`, `.github/core-team.json`) on 2026-11-13 ([comment #6852843978](https://github.com/open-mercato/open-mercato/pull/8582#issuecomment-6852843978)) and recorded in [`upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md`](../../upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md#credential-writes-2026-11-13-8582) (relocated from `BACKWARD_COMPATIBILITY.md` by PR #12316 / `6eeb71b7c9`). No new human approval is implied or added here.
- Client/operator migration and CLI guide alignment: [`upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md`](../../upgrade-notes/unreleased/0000-bootstrap-from-0.10.0.md#credential-policy-enforcement-3821) and [`apps/docs/docs/cli/auth-setup.mdx`](../../apps/docs/docs/cli/auth-setup.mdx).
- Existing hashes/login and strict regression coverage: `customer_accounts/data/validators.ts` keeps `loginSchema.password` and `passwordChangeSchema.currentPassword` permissive (`z.string().min(1).max(128)`) while enforcing `buildPasswordSchema` on credential writes; `auth/cli.ts` disables all four skip aliases in production (`(process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production'`) and exits 2 on policy failure; `auth/lib/setup-app.ts` validates plaintext primary passwords and explicit derived-account overrides. Covered by `cli-setup-demo-users.test.ts`, `cli-parse-args.test.ts`, `validators.test.ts`, and `TC-AUTH-3821-password-policy.spec.ts` (canonical `@open-mercato/core/helpers/integration/{api,generalFixtures}` imports; sibling #8602 closed 2026-12-19).

### Release-branch status (verified 2026-12-22)

| Branch | Tip checked | PR #8582 status | Notes |
| --- | --- | --- | --- |
| `main` | `abf66af9e5` | Merged (`282bc002de`) | All #8601 criteria satisfied; this PR updates relocated doc links only. |
| `release/v0.11.x` | `dfa4c3f748` | Merged (`282bc002de` ancestor) | Spec, legacy exception entry, upgrade note, CLI docs, code, and tests present. |
| `release/v0.10.x` | `d9f5b7696d` | Missing | `auth/cli.ts` still honors skip aliases in production; `customer_accounts/data/validators.ts` uses `z.string().min(8).max(128)`; no backport PR exists. Requires a dedicated backport of PR #8582 (not this spec-only PR). |
| `release/v0.9.x` | `640d12336c` | Missing | `auth/cli.ts` still honors skip aliases in production; `customer_accounts/data/validators.ts` uses `z.string().min(8).max(128)`; automated backport PR #11382 closed unmerged on 2026-12-10. Requires a dedicated backport of PR #8582 (not this spec-only PR). |

## Final Compliance Report
Source changes retain shared mechanisms and introduce no schema or dependency changes. The named compatibility exception is approved and recorded. Exact-head validation and QA remain required.

## Changelog
- 2026-11-12: Recorded the existing PR implementation, precise contract scope, proposed security-exception argument and pending maintainer decision.

- 2026-11-13: Recorded Piotr Karwatka’s scoped security-exception approval; validation and QA gates retained.
- 2026-11-13: Repaired init credential forwarding so development defaults remain disposable and generated production derived credentials satisfy the configured policy.

- 2026-11-14: Added translated admin reset validation and precise verified-session revocation checks with request/cookie and rapid-reset regressions; protected current-head QA and CI remain required.

- 2026-11-16: Reconciled published localization/session repairs and added responsive portal profile wrapping with browser regression coverage.

- 2026-11-16: Corrected public password-policy recovery guidance, localized profile counts and gated staff security affordances; added component regression coverage.

- 2026-11-16: Confined minimum-width styling to profile card call sites; unrelated PortalCard consumers use the unchanged base implementation.

- 2026-12-22: Reconciled #8601 against merged PR #8582 (`282bc002de`), updated relocated security-exception and upgrade-note links after PR #12316, and recorded release-branch status across `main`, `release/v0.11.x`, `release/v0.10.x`, and `release/v0.9.x`.
