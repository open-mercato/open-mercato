---
pr: 12784
spec: .ai/specs/2026-09-30-forms-module-into-core.md
---

## Portal submission detail requires an active actor (#12784)

**STABLE API behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #12369).**

Portal clients receive `404 NOT_FOUND` when reading a submission without an active actor assignment, including after revocation or deletion. Treat that response as unavailable and guide participants to the authenticated form runner or an invitation that grants access. The response schema for active participants stays the same.

Operators can assign the intended participant and role with the existing Forms actor-management workflow. Staff workflows continue to use the staff submission API with their existing grants. The upgrade requires no configuration or database migration. Existing sessions and stored submissions remain valid.
