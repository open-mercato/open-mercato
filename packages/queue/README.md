# @open-mercato/queue 📬

Flexible job queue runtime for local and distributed execution.

`@open-mercato/queue` provides a unified queue API with strategy support (local or BullMQ), worker contracts, and scalable background processing.

## Why this package ✨

- ⚙️ One API, multiple queue backends
- 🚀 Built for async workloads and retries
- 🧩 Worker-first design with explicit concurrency
- 🔒 Great fit for idempotent business jobs
- 🔁 Coalescing that collapses bursts without losing the last trigger

## Coalescing 🔁

A job that recomputes something from current state — an order total, a cached projection, a search
document, a realtime broadcast — does not need to run once per trigger. It needs to run once per
*burst*, on the latest state. Give the enqueue a key and repeated triggers collapse into the job
already outstanding for it:

```typescript
await queue.enqueue({ orderId }, { coalesce: { key: `order-totals:${orderId}` } })
```

Ten triggers in a minute then produce at most two runs instead of ten — and none of them is lost.
Triggers arriving while a job for the key is merely *waiting* need no run of their own, because that
job has not read anything yet. Triggers arriving while it is *running* are parked, and exactly one
follow-up run starts when it finishes, carrying the latest payload.

Declare the key once on the queue and no call site can forget it:

```typescript
const queue = createModuleQueue<RecalculateTotals>('order-totals', {
  coalesceBy: (payload) => `order-totals:${payload.orderId}`,
})
```

Both strategies implement this — the async one through BullMQ, the local one on its file-backed
store — so development behaves like production. The async path uses BullMQ's `keepLastIfActive`,
which is why the `bullmq` peer range starts at **5.72.0**: older versions ignore the flag and
silently fall back to dropping the mid-run trigger.

Do not combine `coalesce` with `delayMs`. Collapsing an enqueue collapses its schedule too, and the
strategies resolve that differently — local takes the earlier of the two moments, async leaves the
surviving job on its own. Nothing is dropped either way, but the delay a burst ends up with is not
well defined. Give delayed work its own key, or no key.

## Encrypt persisted job payloads

The default Local and BullMQ providers can seal job payloads with a dedicated AES-256-GCM key. This
covers persistent events, inbound webhook jobs, and other jobs routed to either provider. Independently
installed queue drivers use their own storage and encryption configuration. The queue
keeps top-level `tenantId`, `organizationId`, and `jobType` readable for scoped cleanup. Job IDs,
coalescing keys, queue metadata, and BullMQ failure diagnostics are also readable. Use opaque
identifiers and keep personal data out of handler errors.

1. Deploy the updated queue package to every process that uses the queue, including separate workers
   and embedded workers. Give each process the same `QUEUE_PAYLOAD_ENCRYPTION_KEY`, a base64-encoded
   32-byte secret reserved for the queue. For a zero-downtime rolling rollout across older workers,
   explicitly set `QUEUE_PAYLOAD_ENCRYPTION_MODE=read-only` first (because leaving the mode unset
   defaults to `write` whenever a key is configured). Upgraded workers can read both legacy and
   sealed jobs in `read-only` mode.
2. After every reader has been upgraded and configured, remove the `read-only` override or set
   `QUEUE_PAYLOAD_ENCRYPTION_MODE=write` on all producers. Write mode requires a valid key and seals
   newly stored payloads.

For the Docker Compose starter, pass both variables into the app and any separate worker service
through their service environment, for example with a Compose override.

Workers report jobs they cannot decrypt and defer them without using a handler attempt. Restore the
matching key on the worker to resume processing, or use scoped queue cleanup when removing jobs.

Switching producers back to `read-only` stops new sealing. Keep the key and upgraded readers until
all sealed waiting, delayed, and retained failed jobs have been processed or removed. Existing
plaintext jobs and backups keep their previous format and expire under the deployment's retention
policy.

## Install

```bash
yarn add @open-mercato/queue
```

## Learn more

- GitHub (package): https://github.com/open-mercato/open-mercato/tree/main/packages/queue
- GitHub (project): https://github.com/open-mercato/open-mercato
- Docs: https://docs.openmercato.com

## License

MIT
