---
spec: .ai/specs/enterprise/2026-12-10-elevenlabs-voice-agents-integration.md
---

## ElevenLabs voice agents (Enterprise) and the workflows deferred-agent spot

Everything here is additive. The change only affects apps that opt in.

**New Enterprise package `@open-mercato/enterprise-elevenlabs`** (module `elevenlabs`).
- It is active only when all three flags are set: `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_AGENTS=true` and `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS=true`.
- The env preset is optional and documented in `apps/mercato/.env.example`. It reads `OM_ELEVENLABS_API_KEY`, `OM_ELEVENLABS_REGION`, `OM_ELEVENLABS_POST_CALL_WEBHOOK_SECRET`, `OM_ELEVENLABS_TOOL_SECRET`, `OM_ELEVENLABS_PUBLIC_BASE_URL` and `OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS`.
- New ACL features: `elevenlabs.view`, `elevenlabs.bindings.manage`, `elevenlabs.conversations.start` and `elevenlabs.conversations.view`. The admin role receives them on tenant setup.
- Database: run `yarn db:migrate`. No backfill is needed.
  - `Migration20261214120000_elevenlabs` creates `elevenlabs_agent_bindings`, `elevenlabs_conversations` and `elevenlabs_webhook_receipts`.
  - `Migration20261215120000_elevenlabs_route_keys` creates `elevenlabs_webhook_route_keys`.
  - `Migration20261216140000_elevenlabs_provisioning_fence` adds `pending_tool_removals` and `provisioning_started_at` to the bindings table.
- Data exit:
  - Webhook route keys are excluded from tenant exports.
  - A binding's `route_key` is denied.
  - The GDPR tenant return projects bindings and conversations through an explicit allowlist.

**New workflows injection spot `workflows.instance.step:deferred-agent`** (contract `workflows.instance.step.deferred-agent.v1`).
- It is rendered for an INVOKE_AGENT step that waits on an external agent runtime, in two places: the instance banner (`placement: 'banner'`) and the run step inspector (`placement: 'inspector'`).
- Context: `{ runId, state: 'invoking' | 'pending', stepId, instanceId, placement }`.
- `RunStepInspector` gains an optional `instanceId` prop.
- Widgets that should appear once per page can filter on `placement`.
