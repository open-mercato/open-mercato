---
pr: 12784
surface: "CRUD route factory (`makeCrudRoute`) request organization scope resolution (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-11-30-crud-scope-resolution-fail-closed.md
---

## CRUD request-scope resolution fail-closed behavior (2026-12-16, #12784)

STABLE §7: Authenticated `makeCrudRoute` requests whose directory/RBAC organization-scope lookup throws now fail closed through the CRUD error handler before any hooks or data access, instead of falling back to the session's home organization. Registered `em` / `rbacService` initialization failures in `resolveOrganizationScopeForRequest` propagate instead of being swallowed. Retaining the swallowed-error fallback as a bridge would preserve unverified home-scope reads and writes.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #11189, closes #9220). See the [upgrade notes](../unreleased/2026-12-16-crud-scope-resolution-fail-closed.md) and [specification](../../.ai/specs/2026-11-30-crud-scope-resolution-fail-closed.md).
