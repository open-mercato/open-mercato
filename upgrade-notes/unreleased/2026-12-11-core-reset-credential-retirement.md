---
spec: .ai/specs/implemented/SPEC-038-2026-02-23-invite-user-email.md
---

## Core password changes retire outstanding reset and invitation links (#12265)

After Core successfully sets a staff user's password through the profile or administrative user update, previously issued reset and password-setup links for that user are retired. Users who still need recovery can request a new reset link. Administrators can resend a fresh invitation when password setup is still needed. This takes effect on the next successful password update for each user. Deployment requires no database migration or configuration changes.
