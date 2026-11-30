import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { QueueDriverError, type QueueDriverConsumer, type QueueDriverConsumerOptions } from '@open-mercato/queue/driver'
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

async function waitForClose(stopped: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  let abort: () => void = () => undefined
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new QueueDriverError('timeout'))
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    await Promise.race([stopped, interrupted])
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
    let delay = 200
    while (!polling.signal.aborted) {
      try {
        const message = await adapter.receive(polling.signal)
        if (message === undefined) {
          if (adapter.idleDelayMs) {
            await sleep(adapter.idleDelayMs, undefined, { signal: polling.signal })
          }
        } else if (!polling.signal.aborted) {
          await adapter.process(message, work.signal)
        }
        delay = 200
      } catch {
        if (polling.signal.aborted) return
        await sleep(delay, undefined, { signal: polling.signal }).catch(() => undefined)
        delay = Math.min(delay * 2, 5_000)
      }
    }
  }
  const stopped = Promise.all(Array.from({ length: options.concurrency }, poll)).then(() => undefined)
  return {
    stopped,
    async close({ signal }) {
      polling.abort()
      try {
        await waitForClose(stopped, signal)
      } finally {
        work.abort()
      }
    },
  }
}

export async function withRenewingLease<Result>(
  signal: AbortSignal,
  renewalMs: number,
  renew: (signal: AbortSignal) => Promise<void>,
  deliver: () => Promise<Result>,
): Promise<{ result: Result; valid: boolean }> {
  const complete = new AbortController()
  const renewal = AbortSignal.any([signal, complete.signal])
  let valid = true
  const timer = (async () => {
    while (!renewal.aborted) {
      try {
        await sleep(renewalMs, undefined, { signal: renewal })
      } catch {
        return
      }
      try {
        await renew(signal)
      } catch {
        valid = false
        return
      }
    }
  })()
  try {
    const result = await deliver()
    complete.abort()
    await timer
    return { result, valid: valid && !signal.aborted }
  } finally {
    complete.abort()
    await timer
  }
}
