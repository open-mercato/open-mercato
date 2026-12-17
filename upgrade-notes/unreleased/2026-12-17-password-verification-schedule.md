---
spec: .ai/specs/2026-11-02-pluggable-password-hashing.md
---

## Opt-in password verification profile schedule

No database migration. Refs #11489; this does not establish production inventory coverage or close the issue.

`OM_PASSWORD_VERIFY_SCHEDULE` accepts strict JSON `{profiles:[...],budgets:{...}}`. Argon2 profiles include algorithm, version, memoryCost, timeCost, parallelism, saltLength and outputLength; bcrypt profiles include algorithm and cost. Include configured creation profiles and all accepted historical profiles. Required budgets: maxProfileCount, maxMemoryKiB, maxWorkKiBPasses, maxBcryptWork, maxSaltLength, maxOutputLength, maxConcurrentMemoryKiB, maxConcurrency, maxQueue. Work budgets include cold creation (twice the sum); see the linked spec for exact bounds/units. No production budget defaults are supplied.

Every attempt executes the ordered schedule sequentially in one admission slot. Unlisted credentials still verify through a compatible fallback, retaining timing/resource-budget residuals; a process-once warning flags a miss without credential/profile data. Budgets cover the configured schedule, not unrestricted fallback profiles. Deployment operators must supply authorized inventory/count metadata, maintain the creation/import invariant, measure capacity and latency, and construct/prewarm the shared singleton before traffic in each process. Invalid configuration throws synchronously when constructed; native capability is checked during prewarm. Runtime initialization remains lazy unless deployment bootstrap performs that step.

Unset the new variable to restore previous behavior. Bcrypt defaults, legacy Argon2 rollback flag, injected adapter signatures and post-eligibility opportunistic rehash stay compatible. Existing injected adapters opting into the schedule must honor the extra native options; generated dummy identity is checked. No credentials are rejected merely because their profile is absent from the schedule. Synthetic tests validate operation vectors, not network timing or deployment inventory completeness.
