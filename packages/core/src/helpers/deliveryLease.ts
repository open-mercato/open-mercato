import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export function nextDeliveryLease(): Date {
  return new Date(Date.now() + 5 * 60_000)
}

export async function withDeliveryHeartbeat<Result>(
  moduleId: string,
  renew: (until: Date) => Promise<boolean>,
  deliver: () => Result | Promise<Result>,
): Promise<Result> {
  let pending: Promise<void> | undefined
  const interval = setInterval(() => {
    if (pending) return
    pending = renew(nextDeliveryLease())
      .then((owned) => {
        if (!owned) clearInterval(interval)
      })
      .catch(() => {
        getTelemetryRuntime()?.reportError(new Error('[internal] Could not renew delivery claim'), {
          module: moduleId,
          code: `${moduleId}.delivery_claim_renewal_failed`,
        })
      })
      .finally(() => { pending = undefined })
  }, 60_000)
  try {
    return await deliver()
  } finally {
    clearInterval(interval)
    await pending
  }
}
