import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('calendar_sync').child({ component: 'api' })

export function reportCalendarRouteError(error: unknown, code: string) {
  logger.error('Calendar sync request failed', { code })
  getTelemetryRuntime()?.reportError(error, { module: 'calendar_sync', code })
}
