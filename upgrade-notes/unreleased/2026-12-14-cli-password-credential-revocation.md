---
spec: .ai/specs/implemented/SPEC-038-2026-02-23-invite-user-email.md
---

## CLI password changes revoke prior staff credentials (#12550)

`mercato auth set-password` now revokes the staff user's sessions and retires outstanding password-reset and invitation links when it changes the password. Users sign in with the new password or request a fresh recovery link through Forgot password. Operators can keep using the same command and arguments. Deployment requires no database migration or configuration changes.
