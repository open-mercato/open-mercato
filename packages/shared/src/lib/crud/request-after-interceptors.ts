import type {
  ApiInterceptorMethod,
  InterceptorContext,
  InterceptorRequest,
  InterceptorResponseKind,
} from './api-interceptor'
import { runApiInterceptorsAfter } from './interceptor-runner'

const STREAM_CONTENT_TYPES = ['text/event-stream', 'application/x-ndjson', 'application/stream+json']

export function resolveInterceptorResponseKind(response: Response): InterceptorResponseKind {
  const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (STREAM_CONTENT_TYPES.includes(contentType)) return 'stream'
  if (contentType === 'application/json' || contentType.endsWith('+json')) return 'json'
  return 'other'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return isPlainRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function rebuildResponse(
  original: Response,
  body: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(original.headers)
  headers.delete('content-length')
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      headers.set(name, value)
    }
  }
  return new Response(body, {
    status,
    statusText: status === original.status ? original.statusText : undefined,
    headers,
  })
}

export type RunRequestScopeAfterInterceptorsArgs = {
  response: Response
  routePath: string
  method: ApiInterceptorMethod
  request: InterceptorRequest
  context: Omit<InterceptorContext, 'metadata' | 'responseKind'>
}

/**
 * Runs the `after` hooks of request-scope interceptors on a dispatched API response.
 * Only 2xx JSON object bodies are read and may be rewritten or replaced (for example with a 404);
 * streaming and other responses are passed through untouched after the hooks are told their kind.
 * Response headers and cookies are preserved on every rewrite.
 */
export async function runRequestScopeAfterInterceptors(args: RunRequestScopeAfterInterceptorsArgs): Promise<Response> {
  const { response } = args
  if (response.status < 200 || response.status >= 300) return response
  const headerRecord = Object.fromEntries(response.headers.entries())
  const notify = async (responseKind: InterceptorResponseKind) => {
    await runApiInterceptorsAfter({
      routePath: args.routePath,
      method: args.method,
      scope: 'request',
      request: args.request,
      response: { statusCode: response.status, body: {}, headers: headerRecord },
      context: { ...args.context, responseKind },
    })
  }

  const responseKind = resolveInterceptorResponseKind(response)
  if (responseKind !== 'json') {
    await notify(responseKind)
    return response
  }

  const text = await response.text()
  const body = parseJsonRecord(text)
  if (!body) {
    await notify('other')
    return rebuildResponse(response, text, response.status)
  }

  const result = await runApiInterceptorsAfter({
    routePath: args.routePath,
    method: args.method,
    scope: 'request',
    request: args.request,
    response: { statusCode: response.status, body, headers: headerRecord },
    context: { ...args.context, responseKind },
  })
  const normalizedSeed: Record<string, string> = {}
  for (const [name, value] of Object.entries(headerRecord)) {
    normalizedSeed[name.toLowerCase()] = value
  }
  const mutatedHeaders: Record<string, string> = {}
  for (const [name, value] of Object.entries(result.headers)) {
    if (normalizedSeed[name] !== value) {
      mutatedHeaders[name] = value
    }
  }
  return rebuildResponse(response, JSON.stringify(result.body), result.statusCode, mutatedHeaders)
}
