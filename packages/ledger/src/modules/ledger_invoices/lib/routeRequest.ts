import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('ledger_invoices')

export type RouteTranslate = (key: string, fallback: string) => string

/**
 * Reads a JSON request body. A body that is not valid JSON is a caller error,
 * answered with a translated 400 `INVALID_JSON` instead of reaching the
 * unexpected-error path.
 */
export async function readJsonBody(req: Request, translate: RouteTranslate): Promise<unknown> {
  try {
    return await req.json()
  } catch {
    throw new CrudHttpError(400, {
      error: translate('ledger_invoices.errors.invalidJson', 'The request body is not valid JSON.'),
      code: 'INVALID_JSON',
    })
  }
}

/**
 * Records a route failure that has no mapped response: it is logged and sent to
 * the error-reporting funnel under a stable `code`, with the route label as an
 * attribute, before the route answers with a translated 500.
 */
export function reportUnexpectedRouteError(err: unknown, label: string, code: string): void {
  logger.error(`${label} Unexpected error`, { err })
  getTelemetryRuntime()?.reportError(err, {
    module: 'ledger_invoices',
    code,
    attributes: { route: label, errorName: err instanceof Error ? err.name : undefined },
  })
}
