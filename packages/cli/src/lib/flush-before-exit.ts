import { runDeferredShutdownHooks } from '@open-mercato/shared/lib/runtime/deferred-shutdown'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { flushTelemetry } from './flush-telemetry'

export type ExitFlushSteps = {
  flushBroadcasts: () => Promise<void>
  runShutdownHooks?: () => Promise<void>
  flushTelemetry: () => Promise<void>
}

async function flushPendingBrowserBroadcasts(): Promise<void> {
  const { BROADCAST_FLUSH_DEADLINE_MS, flushPendingBroadcasts } = await import(
    '@open-mercato/events/broadcast-coalescer'
  )
  await flushPendingBroadcasts({ deadlineMs: BROADCAST_FLUSH_DEADLINE_MS })
}

/**
 * Runs before a returning CLI command's explicit `process.exit()`, which Node
 * skips `beforeExit` for — the natural-exit path the broadcast-coalescer
 * shutdown hook relies on to deliver a burst's trailing browser dispatch.
 *
 * Step order:
 * 1. Broadcast flush — runs FIRST while event transports are still open so its
 *    final `pg_notify`/browser dispatch and the telemetry it produces succeed.
 *    Capped at BROADCAST_FLUSH_DEADLINE_MS (3000ms), so a stalled Postgres
 *    connection at exit degrades to a dropped tail instead of hanging.
 * 2. Deferred shutdown hooks (`runDeferredShutdownHooks`) — runs registered
 *    process-level teardown/flush hooks (honoring each hook's `deadlineMs`
 *    when configured) before telemetry flushes so hook errors and timeouts
 *    still reach the telemetry exporter.
 * 3. Telemetry flush — runs LAST so spans, logs, and errors from both earlier
 *    steps are exported before process exit.
 *
 * All steps are best-effort: none can reject, and none changes the command's
 * exit code.
 *
 * `flushPendingBroadcasts` is imported dynamically from the
 * `broadcast-coalescer` deep path only after `run()` has bootstrapped the app,
 * so this module never loads the Postgres driver ahead of `initTelemetry()`.
 */
export async function flushBeforeExit(steps: Partial<ExitFlushSteps> = {}): Promise<void> {
  const flushBroadcasts = steps.flushBroadcasts ?? flushPendingBrowserBroadcasts
  try {
    await flushBroadcasts()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`[events] Broadcast flush on exit failed; the last browser refresh may be lost: ${reason}`)
  }
  const runShutdownHooks = steps.runShutdownHooks ?? runDeferredShutdownHooks
  try {
    await runShutdownHooks()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(`[runtime] Deferred shutdown hooks on exit failed: ${reason}`)
    reportTelemetryError(error, {
      module: 'cli',
      code: 'cli.deferred_shutdown_exit_failed',
    })
  }
  await (steps.flushTelemetry ?? flushTelemetry)()
}
