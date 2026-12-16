# Seal persisted queue payloads during a rolling upgrade

- **Scope** — OSS, `@open-mercato/queue` and its Local and BullMQ strategies
- **Status** — Implementation under review
- **Tracker** — [#10178](https://github.com/open-mercato/open-mercato/issues/10178) · [#11360](https://github.com/open-mercato/open-mercato/pull/11360)

## TLDR

Deploy updated readers in `read-only` mode before turning on sealing for producers. Workers accept both storage formats during the transition. Older workers must leave the fleet before the first sealed write.

## Overview and problem statement

Persistent event and inbound webhook jobs can carry personal data. Redis, local queue files, and their backups can retain that data in plaintext. Sealing at the queue boundary covers both pipelines while preserving the original handler inputs. Producers should still prefer record IDs where workers can reload source data. BullMQ similarly recommends minimizing stored job data and encrypting sensitive data that must travel with jobs. [BullMQ production guidance](https://docs.bullmq.io/guide/going-to-production#protecting-data)

This extends [job coalescing](2026-09-08-queue-job-coalescing.md) by preserving sealed parked follow-ups and [queue status](implemented/2026-06-15-queue-status-dashboard.md) by keeping payload decryption outside the dashboard.

## Proposed solution and architecture

The default Local and BullMQ providers share a codec in the queue provider kit that uses the existing AES-256-GCM helper. These environment variables configure those two providers. Independently installed drivers retain their own storage and encryption behavior, and the public queue driver contract stays unchanged. In `read-only` mode producers keep the legacy storage shape. In `write` mode new jobs store an authenticated `sealedPayload` and only the existing top-level routing fields in `payload`. Workers verify and open the envelope before calling the handler. A failed open defers handling without spending a handler attempt. The original handler payload and public enqueue and worker interfaces stay compatible.

Both strategies preserve the sealed envelope during coalescing, pending delivery, and failed-job retention. The BullMQ completion scrub discards the sealed payload and partial ownership that cannot be reconciled against the absent plaintext. Payload-free job type and timing still support status summaries. The privileged Job Inspector never opens sealed data or attributes these jobs to a tenant by their partial cleartext scope. Its existing ACLs, tenant filter, and audit path continue to govern legacy jobs and the remaining inspection metadata.

## Data model and API contracts

| Record | Stored payload | Reader behavior |
| --- | --- | --- |
| Legacy job | Original `payload` | Pass the same payload to the handler. |
| Sealed job | `sealedPayload` plus a routing-only `payload` with recognized top-level `tenantId`, `organizationId`, and `jobType` | Open with the configured key before delivering the original payload. |
| Retained completed sealed job | A scrubbed payload with job type when available | Report metrics and metadata without recovering discarded business data. |

Job IDs, coalescing keys, queue metadata and failure diagnostics can remain readable. Event IDs, schemas and route signatures stay compatible. Database schema and migration files are unchanged.

## Migration & Backward Compatibility

1. Upgrade every reader, including embedded and separate workers. Provision the same dedicated base64-encoded 32-byte `QUEUE_PAYLOAD_ENCRYPTION_KEY` on each process and leave `QUEUE_PAYLOAD_ENCRYPTION_MODE` unset or `read-only`. Supplying the key alone leaves writes in the legacy format.
2. Verify plaintext and sealed fixture delivery with updated readers before setting `QUEUE_PAYLOAD_ENCRYPTION_MODE=write` on producers. Validate the worker inventory before enabling sealed writes. Invalid keys or write mode without a key fail configuration rather than accepting unreadable jobs.
3. For rollback, return producers to `read-only` first. Keep upgraded readers and the matching key while sealed waiting, delayed and failed jobs remain or may be replayed. Drain or explicitly remove those jobs before rolling back readers or changing the key. Backups keep their original representation and may need the matching key if they contain sealed records.

Older workers cannot process the sealed envelope as its original handler payload. Operators who inspect sealed jobs see the payload-free data permitted by the existing access rules. The default read-only rollout preserves plaintext job inspection. The package uses one key at a time. Restore the matching key to recover deferred reads before relying on normal retries.

## Edge cases and validation

- Local and Redis tests check original handler delivery from mixed stores, absence of fixture personal data on disk and in Redis, and scoped removal without opening payloads. [Strategy coverage](../../packages/queue/src/__tests__/payload-encryption.test.ts)
- Cover wrong or absent keys, bounded defer, failed ciphertext retention, and successful delivery after a reader recovers. Check coalescing preserves ciphertext for the follow-up.
- Check that inspection of a sealed job cannot expose business data or a partial ownership record. Confirm the retained completion discards ciphertext and partial ownership while preserving job type.
- Before rollout approval, rehearse a mixed-worker upgrade and rollback against disposable Redis and Local storage. Include a persistent event, an inbound webhook, failed-job retention and the privileged inspector's restricted path.

## Risks & Impact Review

| Risk | Mitigation |
| --- | --- |
| Older readers receive sealed data during deployment. | Upgrade and configure all readers before setting producer write mode. |
| Missing or incorrect keys prevent delivery. | Defer without a handler attempt and restore the matching key before replay. |
| A partial ownership projection could misattribute a sealed job in the dashboard. | Keep sealed job payloads out of inspection and discard partial ownership when scrubbing completed sealed jobs. |
| Historical plaintext or diagnostics remain in storage. | Apply existing retention and keep personal data out of identifiers and handler errors. |

## Implementation plan

1. Verify the shared codec with Local queue and Redis tests.
2. Verify coexistence with coalescing, completion metrics and the privileged inspector.
3. Obtain the maintainer's explicit approval for opt-in writer rollout and current-head protected QA before enabling write mode for a deployment.

## Final compliance report

The change uses the queue and encryption primitives already in the repository. The public handler payload remains the original job, while the stored shape changes on opt-in producers. Technical acceptance of that compatibility boundary and protected QA remain pending on the PR.

## Changelog

- 2026-12-16 — Backported to `release/v0.10.x`: the codec lives in `packages/queue/src/payload-encryption.ts` and applies to the in-package Local and async (BullMQ) strategies. That line has no Job Inspector and removes completed BullMQ jobs, so the inspector and completion-scrub behavior above does not apply there.
- 2026-12-05 — Moved encryption into the extracted default providers and documented the scope of the configuration.
- 2026-12-01 — Documented the mixed-format rollout, rollback and queue-inspection boundary for review.
