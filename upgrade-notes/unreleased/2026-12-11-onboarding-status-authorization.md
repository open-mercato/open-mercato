---
pr: 12073
spec: .ai/specs/implemented/SPEC-014-2026-01-28-onboarding-activation-login.md
---

## Onboarding status authorization (#12073)

Clients polling `GET /api/onboarding/onboarding/status` with only the tenant routing cookie now receive 403. Follow the onboarding verification redirect and keep its HTTP-only status cookie in the same browser or cookie-aware client for polling. The status cookie expires after one hour. Users with an expired cookie or a preparation page open before the upgrade can reopen their verification link or follow their workspace-ready email.

Deploy the verify and status handlers together across all replicas using the existing JWT signing configuration. No database migration or configuration changes are required.
