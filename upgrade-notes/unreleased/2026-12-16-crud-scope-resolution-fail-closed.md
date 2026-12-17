---
pr: 12784
spec: .ai/specs/2026-11-30-crud-scope-resolution-fail-closed.md
---

## CRUD request-scope lookup failures no longer use the home organization (#12784)

**STABLE API behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #11189, closes #9220).**

Authenticated `makeCrudRoute` requests whose directory/RBAC scope lookup throws now fail closed through the existing CRUD error handler before any CRUD hooks or data access. Previously they could continue with the session's home organization, even when the selected/narrowed organization could not be verified. Tenant-only routes also fail when their resolver rejects. Fallbacks for unregistered optional dependencies and valid resolved scopes remain supported. Failures during registered entity manager or RBAC service initialization are handled as scope lookup errors.

- **Clients:** handle the error without treating the home organization as an authorized fallback — preserve the user's operation, restore a valid organization selection or wait for directory/RBAC recovery, then retry with a fresh request. Do not refresh or discard a valid session merely because scope resolution failed. Organization-scoped writes additionally expose additive `organization_scope_empty` (`403`) and `organization_scope_required` (`400`) codes; the latter's message is translated (`api.errors.organizationRequired`) with the existing English fallback.
- **Operators:** restore the failing directory/RBAC dependency and confirm a correctly scoped read and write before resuming affected traffic. No credentials or stored rows need conversion.
- **Compatibility:** a flag or bridge retaining swallowed lookup errors preserves the defect and is not provided. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception. See [the specification](../../.ai/specs/2026-11-30-crud-scope-resolution-fail-closed.md).
