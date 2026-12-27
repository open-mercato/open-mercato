import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import {
  DEFAULT_POSTGRES_EVENT_TRANSPORT_ID,
  closeEventTransports,
  ensureEventTransportsInitialized,
  getActiveBrowserEventTransport,
  getBrowserEventTransportDiagnostics,
  isEventTransportError,
  isExplicitBrowserEventTransportSelected,
  resolvePostgresEventTransport,
  type EventTransportState,
} from '../../transport'

export interface EventTransportStatusReport {
  mode: 'default' | 'explicit'
  providerId: string
  lane: 'browser'
  state: EventTransportState
  reasonCode?: string
  namespace?: string
  privateLane: {
    providerId: typeof DEFAULT_POSTGRES_EVENT_TRANSPORT_ID
    state: EventTransportState
    reasonCode?: string
  }
}

export async function collectEventTransportStatus(
  options: { timeoutMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<EventTransportStatusReport> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 5_000
  const explicit = isExplicitBrowserEventTransportSelected(env)

  let browserState: EventTransportState = 'unavailable'
  let browserReasonCode: string | undefined
  let browserNamespace: string | undefined

  try {
    await ensureEventTransportsInitialized({ env, timeoutMs })
    if (explicit) {
      const runtime = getActiveBrowserEventTransport()
      if (runtime) {
        browserNamespace = runtime.namespace
        const health = await runtime.healthcheck({ timeoutMs })
        browserState = health.state
        browserReasonCode = health.reasonCode
      } else {
        browserState = 'unavailable'
        browserReasonCode = 'not_initialized'
      }
    }
  } catch (error) {
    browserState = 'unavailable'
    browserReasonCode = isEventTransportError(error) ? error.code : 'unavailable'
  }

  let privateState: EventTransportState = 'unavailable'
  let privateReasonCode: string | undefined
  try {
    const postgres = await resolvePostgresEventTransport({ env, timeoutMs })
    const pgHealth = await postgres.healthcheck({ timeoutMs })
    privateState = pgHealth.state
    privateReasonCode = pgHealth.reasonCode
    if (!explicit) {
      browserNamespace = postgres.namespace
      browserState = pgHealth.state
      browserReasonCode = pgHealth.reasonCode
    }
  } catch (error) {
    privateState = 'unavailable'
    privateReasonCode = isEventTransportError(error) ? error.code : 'unavailable'
    if (!explicit) {
      browserState = privateState
      browserReasonCode = privateReasonCode
    }
  }

  const diagnostics = getBrowserEventTransportDiagnostics(env)
  return {
    mode: diagnostics.mode,
    providerId: diagnostics.providerId,
    lane: 'browser',
    state: browserState,
    ...(browserReasonCode ? { reasonCode: browserReasonCode } : {}),
    ...(browserNamespace ? { namespace: browserNamespace } : {}),
    privateLane: {
      providerId: DEFAULT_POSTGRES_EVENT_TRANSPORT_ID,
      state: privateState,
      ...(privateReasonCode ? { reasonCode: privateReasonCode } : {}),
    },
  }
}

const transportStatusCommand: ModuleCli = {
  command: 'transport-status',
  async run(rest) {
    const jsonOutput = rest.includes('--json')
    try {
      const report = await collectEventTransportStatus()
      if (jsonOutput) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
      } else {
        const lines = [
          `Browser event transport: ${report.providerId} (${report.mode})`,
          `  lane: ${report.lane}`,
          `  state: ${report.state}${report.reasonCode ? ` (${report.reasonCode})` : ''}`,
          ...(report.namespace ? [`  namespace: ${report.namespace}`] : []),
          `Private coordination lane: ${report.privateLane.providerId}`,
          `  state: ${report.privateLane.state}${report.privateLane.reasonCode ? ` (${report.privateLane.reasonCode})` : ''}`,
        ]
        process.stdout.write(`${lines.join('\n')}\n`)
      }
      if (report.state !== 'ready' || report.privateLane.state !== 'ready') {
        process.exitCode = 1
      }
    } finally {
      await closeEventTransports()
    }
  },
}

export default [transportStatusCommand]
