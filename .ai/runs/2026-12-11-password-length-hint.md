# Explain the password length limit in plain language

Source doc: .ai/specs/2026-12-11-password-length-hint.md

Issue #12227 asks for practical guidance in the existing password requirements. Update Auth’s locale values and the Auth and Enterprise fallbacks. Keep the existing password validator and the fallback served under other translation prefixes.

## Progress

### Phase 1 — Password requirements copy

- [x] 1.1 Characterize the existing description using the profile tests and shared password policy suite. — 2d2132d310
- [x] 1.2 Update the labels and verify the profile forms and translations. — 25f5523d7c
- [x] 1.3 Archive the guidance requirement in the capability specification. — 83ef8168ba

The full local validation gate passed. Browser evidence is tracked on [PR #12245](https://github.com/open-mercato/open-mercato/pull/12245).
