---
pr: 12073
surface: "GET /api/onboarding/onboarding/status (STABLE §7)"
classification: STABLE
waiver_by: kmrosiek
spec: .ai/specs/implemented/SPEC-014-2026-01-28-onboarding-activation-login.md
---

# Onboarding status authorization (#12073)

## 2026-12-09 — #10621

STABLE API (§7): `GET /api/onboarding/onboarding/status` needs the signed status cookie from verification; a routing-cookie bridge would keep unverified access. [Migration](../unreleased/2026-12-11-onboarding-status-authorization.md). Waiver acknowledged by core-team member kmrosiek in [#12073](https://github.com/open-mercato/open-mercato/pull/12073#issuecomment-7681018749).
