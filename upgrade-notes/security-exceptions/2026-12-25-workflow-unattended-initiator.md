---
pr: 14298
surface: "Workflow CALL_API and INVOKE_AGENT unattended initiator resolution and error-handler event-identity enforcement (STABLE §3/§7 core workflows runtime)"
classification: STABLE
waiver_by: "@kmrosiek"
spec: .ai/specs/2026-11-16-workflow-event-identity-rollout.md
---

## Workflow unattended CALL_API and INVOKE_AGENT author-role fallback removal (2026-12-25, #13891)

Previously, workflow instances with a missing or blank `metadata.initiatedBy` — including error-handler workflows and event/schedule-started Enterprise processes — caused `resolveCallApiRoleIds` and `resolveWorkflowPrincipalUserId` in `@open-mercato/core/modules/workflows` to fall back to `definition.createdBy`. Any less-privileged user able to trigger an error handler or an event/schedule process bound to an administrator-authored workflow could therefore execute `CALL_API` or `INVOKE_AGENT` activities with the administrator's roles. Retaining a deprecation bridge, toggle, or legacy fallback to `definition.createdBy` would keep this privilege-escalation vector exploitable throughout the deprecation window.

Unattended markers (`trigger:`, `error-handler:`, `process:`) and missing or blank initiators now fail closed for both `CALL_API` and `INVOKE_AGENT` unless the workflow definition declares an explicit `grantedFeatures` execution grant. Error-handler starts also enforce `assertTrustedEventTriggerIdentity` on persisted event-labelled parent instances. Manual user-initiated workflows and definitions with explicit `grantedFeatures` keep their existing behavior.

Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-25 under the Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14298#issuecomment-8078130853)). See the [upgrade note](../unreleased/2026-12-24-workflow-unattended-initiator.md), [workflow event identity rollout spec](../../.ai/specs/2026-11-16-workflow-event-identity-rollout.md#migration--backward-compatibility), and [server-side security boundaries spec](../../.ai/specs/2026-12-07-server-side-security-boundaries.md#migration--backward-compatibility).
