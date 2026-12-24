---
spec: .ai/specs/enterprise/2026-11-13-customer-portal-mfa.md
---

## Portal MFA policies can only tighten a broader mandate

No database migration.

- Customer-portal MFA enforcement now combines platform, tenant and organisation policies the same way staff MFA already does. MFA is required when any applicable portal policy is enforced.
- A tenant or organisation portal policy with enforcement off no longer cancels a platform (or tenant) portal MFA requirement. Tenants that relied on that weaker first-match behaviour will see portal MFA required again after upgrade.
- Allowed methods still narrow from the broadest enforced portal policy, and the earliest deadline still wins.
