---
spec: .ai/specs/GDPR/2026-11-15-gdpr-ready-deployments-program.md
---

## Marketing email consent evidence and withdrawal

Apply the auth and onboarding migrations during deployment. New browser signups capture the marketing label as submitted and retain its translation key and SHA-256 digest in the consent ledger. The digest covers controller substitutions and link captions. Existing ledger entries retain their original seals.

Staff can turn off marketing email consent from their profile. Administrators with `auth.users.edit` can record a withdrawal for an accessible user from the Consents panel.
