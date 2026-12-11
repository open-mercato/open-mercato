---
pr: 11360
spec: .ai/specs/2026-12-01-queue-payload-encryption.md
---

## Queue payload encryption (#10178)

Workers can read sealed payloads and legacy jobs from Redis and the local queue store. Deploy
updated readers with a shared `QUEUE_PAYLOAD_ENCRYPTION_KEY` before setting
`QUEUE_PAYLOAD_ENCRYPTION_MODE=write` on producers. Existing jobs keep their stored format. See
the [queue rollout and rollback instructions](../../packages/queue/README.md#encrypt-persisted-job-payloads).

See the [queue payload compatibility specification](../../.ai/specs/2026-12-01-queue-payload-encryption.md#migration--backward-compatibility).
