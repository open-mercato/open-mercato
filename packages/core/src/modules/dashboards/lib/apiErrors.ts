import { NextResponse } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

/** A JSON error response with a translated message; the fallback is the English text. */
export async function dashboardsErrorResponse(
  key: string,
  fallback: string,
  status: number,
  extra?: Record<string, unknown>,
): Promise<NextResponse> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate(key, fallback), ...(extra ?? {}) }, { status })
}

/** Routes an error a dashboards route handles itself (falls back, answers 500) to error reporting. */
export function reportDashboardsError(error: unknown, code: string, attributes?: Record<string, string | number | boolean>): void {
  reportTelemetryError(error, { module: 'dashboards', code: `dashboards.${code}`, ...(attributes ? { attributes } : {}) })
}
