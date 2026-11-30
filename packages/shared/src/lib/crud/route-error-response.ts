import { randomUUID } from 'node:crypto'
import { resolveTranslations } from '../i18n/server'
import type { TranslateWithFallbackFn } from '../i18n/translate'
import { getTelemetryRuntime } from '../telemetry/runtime'

// An inbound `x-request-id` is caller-controlled, so it is only reused when it still
// looks like an id. `Headers.get()` yields '' for an empty or whitespace-only header —
// which `??` would not replace — and an unbounded value carrying spaces or `=` would
// forge fields in the unquoted `key=value` log line this id exists to be read from.
const INBOUND_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/

export function resolveRequestId(request?: Request): string {
  const inbound = request?.headers.get('x-request-id')?.trim()
  if (inbound && INBOUND_REQUEST_ID_PATTERN.test(inbound)) return inbound
  return randomUUID()
}

type RouteErrorOptions = {
  request: Request
  module: string
  code: string
  status?: number
  translate?: TranslateWithFallbackFn
  body?: (message: string) => Record<string, unknown>
}

export async function toRouteErrorResponse(
  error: unknown,
  { request, module, code, status = 500, translate, body }: RouteErrorOptions,
): Promise<Response> {
  const requestId = resolveRequestId(request)
  getTelemetryRuntime()?.reportError(error, { module, code, attributes: { requestId } })

  const translateError = translate ?? (await resolveTranslations()).translate
  const message = translateError('api.errors.internal', 'Internal server error')
  return Response.json(
    { ...(body ? body(message) : { error: message }), requestId },
    { status, headers: { 'x-request-id': requestId } },
  )
}
