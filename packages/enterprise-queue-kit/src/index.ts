import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { QueueDriverError, type QueueDriverConsumer, type QueueDriverConsumerOptions } from '@open-mercato/queue/driver'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { parseBooleanWithDefault } from '@open-mercato/shared/lib/boolean'

export function requireEnterpriseQueue(): void {
  if (!parseBooleanWithDefault(process.env.OM_ENABLE_ENTERPRISE_MODULES, false)) {
    throw new QueueDriverError('enterprise_required')
  }
}

export function resourceIdentity(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function operationSignal(parent: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)])
}

async function waitForOperation<Result>(operation: Promise<Result>, signal: AbortSignal): Promise<Result> {
  if (signal.aborted) {
    void operation.catch(() => undefined)
    signal.throwIfAborted()
  }
  let abort: () => void = () => undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new QueueDriverError('timeout'))
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([operation, interrupted])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function startPollingConsumer<Message>(options: QueueDriverConsumerOptions, adapter: {
  receive(signal: AbortSignal): Promise<Message | undefined>
  process(message: Message, signal: AbortSignal): Promise<void>
  idleDelayMs: number
}): QueueDriverConsumer {
  options.signal.throwIfAborted()
  const polling = new AbortController()
  const work = new AbortController()
  async function poll(): Promise<void> {
    let consecutiveReceiveFailures = 0
    while (!polling.signal.aborted) {
      let message: Message | undefined
      try {
        message = await adapter.receive(polling.signal)
        consecutiveReceiveFailures = 0
      } catch {
        if (polling.signal.aborted) return
        consecutiveReceiveFailures += 1
        if (consecutiveReceiveFailures >= 8) {
          polling.abort()
          throw new QueueDriverError('unavailable')
        }
        const backoff = Math.min(200 * 2 ** (consecutiveReceiveFailures - 1), 5_000)
        await sleep(backoff * (0.8 + Math.random() * 0.4), undefined, { signal: polling.signal }).catch(() => undefined)
        continue
      }
      if (message === undefined) {
        if (adapter.idleDelayMs) {
          await sleep(adapter.idleDelayMs, undefined, { signal: polling.signal }).catch(() => undefined)
        }
      } else if (!polling.signal.aborted) {
        try {
          await adapter.process(message, work.signal)
        } catch {
          getTelemetryRuntime()?.reportError(new QueueDriverError('unavailable'), {
            module: 'queue',
            code: 'queue.provider_settlement_failed',
          })
        }
      }
    }
  }
  const stopped = Promise.all(Array.from({ length: options.concurrency }, poll)).then(() => undefined)
  return {
    stopped,
    async close({ signal }) {
      polling.abort()
      const interrupt = () => work.abort()
      signal.addEventListener('abort', interrupt, { once: true })
      try {
        await waitForOperation(stopped, signal)
      } finally {
        signal.removeEventListener('abort', interrupt)
        work.abort()
      }
    },
  }
}

export function createPollingLease(signal: AbortSignal, startedAt: number, visibilityMs: number) {
  let expiresAt = startedAt + visibilityMs
  let lost = false
  function invalidate(): void {
    if (lost) return
    lost = true
    try {
      getTelemetryRuntime()?.reportError(new QueueDriverError('timeout'), {
        module: 'queue',
        code: 'queue.polling_lease_lost',
      })
    } catch {
      // Telemetry must not interfere with fencing the receipt.
    }
  }
  function remainingMs(): number {
    return expiresAt - performance.now()
  }
  function check(remaining: number): boolean {
    if (signal.aborted || remaining < 1) invalidate()
    return !lost
  }
  function isValid(): boolean {
    return check(remainingMs())
  }
  function operation(): AbortSignal {
    const remaining = Math.floor(remainingMs())
    if (!check(remaining)) throw new QueueDriverError('timeout')
    return operationSignal(signal, remaining)
  }
  return {
    isValid,
    operation,
    remainingMs,
    async renew(renew: (signal: AbortSignal) => Promise<void>): Promise<void> {
      const requestedAt = performance.now()
      try {
        const bounded = operation()
        await waitForOperation(renew(bounded), bounded)
        if (isValid()) expiresAt = requestedAt + visibilityMs
      } catch {
        invalidate()
      }
    },
  }
}

export async function withRenewingLease<Result>(
  signal: AbortSignal,
  renewalMs: number,
  renew: (signal: AbortSignal) => Promise<void>,
  deliver: (isLeaseValid: () => boolean) => Promise<Result>,
  lease?: ReturnType<typeof createPollingLease>,
): Promise<{ result: Result; valid: boolean }> {
  const complete = new AbortController()
  const renewal = AbortSignal.any([signal, complete.signal])
  let valid = true
  const isValid = () => valid && (lease ? lease.isValid() : !signal.aborted)
  const timer = (async () => {
    while (!renewal.aborted && isValid()) {
      try {
        const delay = lease ? Math.min(renewalMs, Math.max(1, Math.floor(lease.remainingMs() / 3))) : renewalMs
        await sleep(delay, undefined, { signal: renewal })
      } catch {
        return
      }
      if (renewal.aborted || !isValid()) return
      try {
        if (lease) await lease.renew(renew)
        else await renew(signal)
      } catch {
        valid = false
        return
      }
    }
  })()
  try {
    const result = await deliver(isValid)
    complete.abort()
    await timer
    return { result, valid: isValid() }
  } finally {
    complete.abort()
    await timer
    lease?.isValid()
  }
}
