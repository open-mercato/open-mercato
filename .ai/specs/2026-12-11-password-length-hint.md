# Explain the password length limit in plain language

## TLDR

Show a character-based explanation of the existing password length limit. Apply the same wording to the standard profile and Enterprise Security password forms.

## Problem Statement

The existing hint measures the limit in bytes and names UTF-8. Users need to understand how accents and emoji affect the number of characters they can enter. The Polish hint also uses the wrong grammatical form for 72. [Issue #12227](https://github.com/open-mercato/open-mercato/issues/12227)

## Proposed Solution

Use the existing maximum-length requirement and its `{max}` value. The English text reads “Up to {max} characters with English letters, numbers, and punctuation like ! (fewer with accented letters or emoji)” The Polish text reads “Do {max} znaków przy użyciu liter alfabetu angielskiego, cyfr i znaków takich jak ! (mniej, jeśli używasz np. ą, é lub emoji)” German, Spanish, and Korean use equivalent wording with locally recognizable examples where appropriate.

The shared validator continues to enforce a 72-byte ceiling. A password made with single-byte characters can fit 72 characters. Accented characters and emoji can reach the limit sooner. [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#input-limits-of-bcrypt)

## Resolved assumptions (autonomous defaults)

| Decision | Rationale |
| --- | --- |
| Keep the maximum in the requirements hint. | Users get the explanation before entering a password. This uses the existing hint and feedback for an invalid password. |

## Architecture and compatibility

Keep `auth.password.requirements.maxBytes` and the existing interpolation parameter. Update the Auth locale values, the shared formatter’s English fallback, and the Enterprise checklist’s English fallback. The admin user create and edit forms, the password reset form, and the Auth CLI use the Auth formatter and inherit the revised wording. Keep the existing fallback for custom translation prefixes, including the onboarding form and its API validation feedback. The current validator, requirement IDs, API responses, stored credentials, and password hashing all retain their existing behavior. Reverting the copy restores the previous wording without a migration.

## UI/UX

The wording appears in the existing description for the New password field on `/backend/auth/profile` and `/backend/profile/change-password`, and in the requirements checklist on `/backend/profile/security` when Enterprise Security is enabled. Reuse the current layout and field associations. [Current Polish profile screenshot](https://raw.githubusercontent.com/open-mercato/open-mercato/qa-evidence-pr-10729/pr-10729/FR-001-password-hint.png)

## 📝 Delta

### Capability: profile-password-requirements

#### MODIFIED Requirement: Maximum password length guidance

The profile password forms shall describe the maximum using a character count qualified by examples of characters that can reduce the limit.

##### Scenario: Standard profile in English

- WHEN a user opens the OSS password form
- THEN the New password field describes the maximum in English and explains that accents or emoji can reduce the character count

##### Scenario: Enterprise Security profile in Polish

- WHEN a user opens the Enterprise Security password form with Polish selected
- THEN Nowe hasło includes the equivalent Polish description and the translated maximum uses the same policy value

Frozen by: `packages/core/src/modules/auth/__integration__/TC-AUTH-PROFILE-001-credential-changes.spec.ts`, `packages/enterprise/src/modules/security/__integration__/TC-SEC-016-password-change-feedback.spec.ts`

## Risks and verification

A bare character count would overstate what some passwords can contain. Keep the examples in every translation and retain the existing tests for the accepted and rejected byte boundaries. Extend the profile Playwright coverage to assert the visible English guidance on both standard profile routes and the accessible Polish guidance on the Enterprise Security route, using the existing disposable-user fixtures. The existing tests continue to exercise password updates through `/api/auth/profile` and `/api/security/profile/password`, followed by login with the new password.

## Implementation Plan

### Phase 1 — Password requirements copy

1. Characterize the existing description using the two profile tests listed above and the shared password policy suite.
2. Update the five translations and two English fallbacks. Update both profile tests and the formatter test, preserving the existing multibyte validation coverage. Verify both profiles and the i18n checks.
3. Archive the requirement in `.ai/specs/capabilities/profile-password-requirements.md`.

## Changelog

- 2026-12-11 — Proposed shared password length wording and profile verification for issue #12227.
