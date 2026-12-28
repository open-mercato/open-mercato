import type {
  ApiInterceptorMethod,
  ApiInterceptorScope,
  InterceptorContext,
  InterceptorRequest,
  InterceptorResponse,
  InterceptorBeforeResult,
} from './api-interceptor'
import type { RowAccessTerm } from '../access/types'
import { getApiInterceptorsForRoute } from './interceptor-registry'
import { authorizeFeatures } from '../../security/featurePolicy'
import { logInterceptorActivity } from '../umes/interceptor-activity'
import { runWithRequestScopeAcquisition } from '../di/request-scope'

const DEFAULT_TIMEOUT_MS = 5000

type BeforeRunOk = {
  ok: true
  request: InterceptorRequest
  metadataByInterceptor: Record<string, Record<string, unknown> | undefined>
  accessTerms?: RowAccessTerm[]
}

type BeforeRunFailed = {
  ok: false
  statusCode: number
  body: Record<string, unknown>
}

export type RunInterceptorsBeforeResult = BeforeRunOk | BeforeRunFailed

export type RunInterceptorsAfterResult = {
  ok: boolean
  statusCode: number
  body: Record<string, unknown>
  headers: Record<string, string>
  mutatedHeaders?: Record<string, string>
}

function sanitizeObject(input?: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!input || typeof input !== 'object') return undefined
  const clean = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
  return Object.keys(clean).length > 0 ? clean : {}
}

function hasRequiredFeatures(features: string[] | undefined, userFeatures: string[] | undefined): boolean {
  return authorizeFeatures(features ?? [], { grantedFeatures: userFeatures ?? [] })
}

function isReplacementStatus(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 200 && value <= 599
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('INTERCEPTOR_TIMEOUT:')
}

async function runWithTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  interceptorId: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`INTERCEPTOR_TIMEOUT:${interceptorId}`)), timeoutMs)
  })
  try {
    return await Promise.race([task, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function toErrorBody(interceptorId: string, error: unknown): Record<string, unknown> {
  const body: Record<string, unknown> = {
    error: 'Internal interceptor error',
  }
  if (process.env.NODE_ENV !== 'production') {
    body.interceptorId = interceptorId
    body.message = error instanceof Error ? error.message : String(error)
  }
  return body
}

// RFC 9110 field-name token. `new Headers()` rejects anything else, and it does so at the call
// site that builds the response rather than here — which is why the merge below validates
// instead of letting the throw escape the runner's attribution.
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const FORBIDDEN_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

class InvalidInterceptorHeaderError extends Error {
  constructor(name: string) {
    super(`Interceptor returned an invalid response header name or value: ${JSON.stringify(name)}`)
    this.name = 'InvalidInterceptorHeaderError'
  }
}

function isPlainHeaderMap(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Validate and normalize interceptor-returned headers into a lowercase map.
 * Rejects arrays, non-plain objects, non-string values, prototype keys, invalid RFC 9110
 * header names, and values outside HTTP field content (HTAB, visible ASCII, and obs-text).
 */
function parseIncomingResponseHeaders(incoming: unknown): Record<string, string> {
  if (!isPlainHeaderMap(incoming)) {
    throw new InvalidInterceptorHeaderError('<headers>')
  }
  const parsed = Object.create(null) as Record<string, string>
  for (const [rawName, rawValue] of Object.entries(incoming)) {
    if (typeof rawValue !== 'string') {
      throw new InvalidInterceptorHeaderError(rawName)
    }
    const name = rawName.toLowerCase()
    if (
      FORBIDDEN_HEADER_KEYS.has(name) ||
      !HEADER_NAME_PATTERN.test(name) ||
      /[^\t\x20-\x7E\x80-\xFF]/.test(rawValue)
    ) {
      throw new InvalidInterceptorHeaderError(rawName)
    }
    parsed[name] = rawValue
  }
  return Object.fromEntries(Object.entries(parsed))
}

function normalizeResponseHeaders(input?: Record<string, string>): Record<string, string> {
  const out = Object.create(null) as Record<string, string>
  for (const [name, value] of Object.entries(input ?? {})) {
    const normalized = String(name).toLowerCase()
    if (FORBIDDEN_HEADER_KEYS.has(normalized)) continue
    out[normalized] = String(value)
  }
  return Object.fromEntries(Object.entries(out))
}

export async function runApiInterceptorsBefore(args: {
  routePath: string
  method: ApiInterceptorMethod
  request: InterceptorRequest
  context: Omit<InterceptorContext, 'metadata'>
  scope?: ApiInterceptorScope
}): Promise<RunInterceptorsBeforeResult> {
  const { routePath, method, context } = args
  let currentRequest: InterceptorRequest = {
    ...args.request,
    body: sanitizeObject(args.request.body),
    query: sanitizeObject(args.request.query),
    headers: { ...(args.request.headers ?? {}) },
  }

  const metadataByInterceptor: Record<string, Record<string, unknown> | undefined> = {}
  const accessTerms: RowAccessTerm[] = []
  const interceptors = getApiInterceptorsForRoute(routePath, method, args.scope)

  for (const entry of interceptors) {
    const interceptor = entry.interceptor
    const before = interceptor.before
    if (!before) continue
    if (!hasRequiredFeatures(interceptor.features, context.userFeatures)) continue

    const startTime = Date.now()
    try {
      const timeoutMs = interceptor.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const invoke = () => before.call(interceptor, currentRequest, context)
      const task = args.scope === 'request' ? runWithRequestScopeAcquisition(invoke) : invoke()
      const result = await runWithTimeout(task, timeoutMs, interceptor.id)

      const normalized: InterceptorBeforeResult = result ?? { ok: true }
      if (args.scope === 'request' && (normalized.body || normalized.query || normalized.headers || normalized.accessTerms?.length)) {
        throw new TypeError('[internal] Request-scoped API interceptors only support admission decisions')
      }
      if (normalized.accessTerms !== undefined && !Array.isArray(normalized.accessTerms)) {
        throw new TypeError('[internal] API interceptor accessTerms must be an array of row access terms')
      }
      if (!normalized.ok) {
        const rejectBody: Record<string, unknown> = {
          error: normalized.message ?? 'Request blocked by API interceptor',
        }
        if (typeof normalized.code === 'string' && normalized.code.length > 0) {
          rejectBody.code = normalized.code
        }
        if (process.env.NODE_ENV !== 'production') {
          rejectBody.interceptorId = interceptor.id
        }
        logInterceptorActivity({
          interceptorId: interceptor.id,
          moduleId: entry.moduleId,
          route: routePath,
          method,
          result: 'blocked',
          durationMs: Date.now() - startTime,
          timestamp: Date.now(),
          statusCode: normalized.statusCode ?? 400,
          message: normalized.message,
        })
        return {
          ok: false,
          statusCode: normalized.statusCode ?? 400,
          body: rejectBody,
        }
      }

      const hasModifications = !!(normalized.headers || normalized.body || normalized.query || normalized.accessTerms?.length)
      logInterceptorActivity({
        interceptorId: interceptor.id,
        moduleId: entry.moduleId,
        route: routePath,
        method,
        result: hasModifications ? 'modified' : 'allowed',
        durationMs: Date.now() - startTime,
        timestamp: Date.now(),
      })

      if (normalized.headers) {
        currentRequest = {
          ...currentRequest,
          headers: {
            ...currentRequest.headers,
            ...normalized.headers,
          },
        }
      }
      if (normalized.body) {
        currentRequest = {
          ...currentRequest,
          body: sanitizeObject(normalized.body),
        }
      }
      if (normalized.query) {
        currentRequest = {
          ...currentRequest,
          query: sanitizeObject(normalized.query),
        }
      }
      if (normalized.accessTerms && normalized.accessTerms.length > 0) {
        accessTerms.push(...normalized.accessTerms)
      }
      metadataByInterceptor[interceptor.id] = normalized.metadata
    } catch (error) {
      if (isTimeoutError(error)) {
        const timeoutBody: Record<string, unknown> = { error: 'Interceptor timeout' }
        if (process.env.NODE_ENV !== 'production') {
          timeoutBody.interceptorId = interceptor.id
        }
        logInterceptorActivity({
          interceptorId: interceptor.id,
          moduleId: entry.moduleId,
          route: routePath,
          method,
          result: 'blocked',
          durationMs: Date.now() - startTime,
          timestamp: Date.now(),
          statusCode: 504,
          message: 'Interceptor timeout',
        })
        return {
          ok: false,
          statusCode: 504,
          body: timeoutBody,
        }
      }
      logInterceptorActivity({
        interceptorId: interceptor.id,
        moduleId: entry.moduleId,
        route: routePath,
        method,
        result: 'blocked',
        durationMs: Date.now() - startTime,
        timestamp: Date.now(),
        statusCode: 500,
        message: error instanceof Error ? error.message : String(error),
      })
      return {
        ok: false,
        statusCode: 500,
        body: toErrorBody(interceptor.id, error),
      }
    }
  }

  return {
    ok: true,
    request: currentRequest,
    metadataByInterceptor,
    accessTerms,
  }
}

export async function runApiInterceptorsAfter(args: {
  routePath: string
  method: ApiInterceptorMethod
  request: InterceptorRequest
  response: InterceptorResponse
  context: Omit<InterceptorContext, 'metadata'>
  metadataByInterceptor?: Record<string, Record<string, unknown> | undefined>
  scope?: ApiInterceptorScope
}): Promise<RunInterceptorsAfterResult> {
  const { routePath, method, context } = args
  const requestScope = args.scope === 'request'
  let body: Record<string, unknown> = { ...(args.response.body ?? {}) }
  let headers: Record<string, string> = normalizeResponseHeaders(args.response.headers)
  const mutatedHeaders: Record<string, string> = {}
  let statusCode = args.response.statusCode

  const interceptors = getApiInterceptorsForRoute(routePath, method, args.scope)
  for (const entry of interceptors) {
    const interceptor = entry.interceptor
    const after = interceptor.after
    if (!after) continue
    if (!hasRequiredFeatures(interceptor.features, context.userFeatures)) continue

    try {
      const timeoutMs = interceptor.timeoutMs ?? DEFAULT_TIMEOUT_MS
      const invoke = () => after.call(
        interceptor,
        args.request,
        { statusCode, body, headers },
        { ...context, metadata: args.metadataByInterceptor?.[interceptor.id] },
      )
      const task = requestScope ? runWithRequestScopeAcquisition(invoke) : invoke()
      const result = await runWithTimeout(task, timeoutMs, interceptor.id)
      if (!result) continue
      if (result.replace && typeof result.replace === 'object') {
        body = { ...result.replace }
      } else if (result.merge && typeof result.merge === 'object') {
        body = { ...body, ...result.merge }
      }
      if (result.headers !== undefined) {
        const incoming = parseIncomingResponseHeaders(result.headers)
        headers = { ...headers, ...incoming }
        Object.assign(mutatedHeaders, incoming)
      }
      if (requestScope && result.statusCode !== undefined) {
        if (!isReplacementStatus(result.statusCode)) {
          throw new TypeError('[internal] Request-scoped after interceptors must return a status between 200 and 599')
        }
        statusCode = result.statusCode
        if (statusCode >= 300) break
      }
    } catch (error) {
      if (isTimeoutError(error)) {
        const timeoutBody: Record<string, unknown> = { error: 'Interceptor timeout' }
        if (process.env.NODE_ENV !== 'production') {
          timeoutBody.interceptorId = interceptor.id
        }
        const mutated = Object.keys(mutatedHeaders).length > 0 ? { mutatedHeaders } : {}
        return {
          ok: false,
          statusCode: 504,
          body: timeoutBody,
          headers,
          ...mutated,
        }
      }
      const mutated = Object.keys(mutatedHeaders).length > 0 ? { mutatedHeaders } : {}
      return {
        ok: false,
        statusCode: 500,
        body: toErrorBody(interceptor.id, error),
        headers,
        ...mutated,
      }
    }
  }

  const mutated = Object.keys(mutatedHeaders).length > 0 ? { mutatedHeaders } : {}
  return {
    ok: true,
    statusCode,
    body,
    headers,
    ...mutated,
  }
}
