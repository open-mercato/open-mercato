import { createHash, randomBytes } from 'node:crypto'
import type { NextResponse } from 'next/server'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { onModulesRegistered } from '@open-mercato/shared/lib/modules/registry'
import {
  attachOpenApiDocsToModules,
  buildOpenApiDocument,
  generateMarkdownFromOpenApi,
  sanitizeOpenApiDocument,
} from '@open-mercato/shared/lib/openapi'
import type { OpenApiDocument } from '@open-mercato/shared/lib/openapi'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import {
  enforceIpRateLimit,
  RATE_LIMIT_FALLBACK_KEY,
  resolveRateLimiterService,
  type EnforceIpRateLimitOptions,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import type { RateLimitConfig } from '@open-mercato/shared/lib/ratelimit/types'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ApiRouteManifestEntry, Module } from '@open-mercato/shared/modules/registry'
import { APP_VERSION } from '@open-mercato/shared/lib/version'
import { resolveApiDocsBaseUrl } from './resources'

/**
 * The exports render differently for anonymous and authenticated callers, so
 * they must never be served from a shared cache keyed on the URL alone.
 */
export const API_DOCS_CALLER_SCOPED_HEADERS = {
  'cache-control': 'no-store',
  vary: 'Cookie, Authorization',
} as const

export const API_DOCS_CACHE_MAX_ENTRIES = 16

export const API_DOCS_RATE_LIMIT_DEFAULTS = {
  points: 30,
  duration: 60,
  blockDuration: 60,
  keyPrefix: 'api-docs',
} as const

const API_DOCS_CACHE_STORE_KEY = Symbol.for('@open-mercato/core.apiDocsDocumentCache')
export const API_DOCS_INTERNAL_FETCH_HEADER = 'x-om-api-docs-internal-fetch'
const INTERNAL_FETCH_TOKEN_TTL_MS = 10_000
const INTERNAL_FETCH_TOKEN_MAX_ENTRIES = 64

type ApiDocsCacheEntry = {
  doc: OpenApiDocument
  json: string | null
  markdown: string | null
  sourceFingerprint: string | null
}

type ApiDocsCacheStore = {
  entries: Map<string, ApiDocsCacheEntry>
  inFlightDocs: Map<string, Promise<ApiDocsCacheEntry>>
  inFlightMarkdown: Map<string, Promise<string>>
  internalFetchTokens: Map<string, number>
  generation: number
  listenerRegistered: boolean
}

const moduleFingerprintMemo = new WeakMap<Module[], string>()
const apiRoutesFingerprintMemo = new WeakMap<ApiRouteManifestEntry[], string>()

function getApiDocsCacheStore(): ApiDocsCacheStore {
  const globals = globalThis as unknown as Record<symbol, ApiDocsCacheStore | undefined>
  let store = globals[API_DOCS_CACHE_STORE_KEY]
  if (!store) {
    store = {
      entries: new Map(),
      inFlightDocs: new Map(),
      inFlightMarkdown: new Map(),
      internalFetchTokens: new Map(),
      generation: 0,
      listenerRegistered: false,
    }
    globals[API_DOCS_CACHE_STORE_KEY] = store
  }
  if (!store.internalFetchTokens) {
    store.internalFetchTokens = new Map()
  }
  if (!store.listenerRegistered) {
    store.listenerRegistered = true
    try {
      if (typeof onModulesRegistered === 'function') {
        onModulesRegistered(() => {
          clearApiDocsCache()
        })
      }
    } catch {
      // Ignore if registry listeners are unavailable in isolated unit tests.
    }
  }
  return store
}

export function clearApiDocsCache(): void {
  const store = getApiDocsCacheStore()
  store.generation += 1
  store.entries.clear()
  store.inFlightDocs.clear()
  store.inFlightMarkdown.clear()
  store.internalFetchTokens.clear()
}

function pruneExpiredInternalFetchTokens(store: ApiDocsCacheStore, now: number): void {
  for (const [token, expiresAt] of store.internalFetchTokens) {
    if (expiresAt <= now) {
      store.internalFetchTokens.delete(token)
    }
  }
}

/**
 * Issues a short-lived, single-use, process-local token so `/docs/api` can
 * populate the shared document cache via a local loopback fetch after already
 * passing `enforceApiDocsRateLimit`, without double-charging the rate limiter.
 */
export function issueInternalApiDocsFetchToken(): string {
  const store = getApiDocsCacheStore()
  const now = Date.now()
  pruneExpiredInternalFetchTokens(store, now)
  const token = randomBytes(32).toString('hex')
  store.internalFetchTokens.set(token, now + INTERNAL_FETCH_TOKEN_TTL_MS)
  while (store.internalFetchTokens.size > INTERNAL_FETCH_TOKEN_MAX_ENTRIES) {
    const oldestToken = store.internalFetchTokens.keys().next().value
    if (oldestToken === undefined) break
    store.internalFetchTokens.delete(oldestToken)
  }
  return token
}

function consumeInternalApiDocsFetchToken(rawToken: string | null): boolean {
  if (!rawToken) return false
  const store = getApiDocsCacheStore()
  const now = Date.now()
  pruneExpiredInternalFetchTokens(store, now)
  const expiresAt = store.internalFetchTokens.get(rawToken)
  if (expiresAt === undefined) return false
  store.internalFetchTokens.delete(rawToken)
  return expiresAt > now
}

export function getApiDocsRateLimitConfig(): RateLimitConfig {
  return readEndpointRateLimitConfig('API_DOCS', API_DOCS_RATE_LIMIT_DEFAULTS)
}

async function resolveApiDocsRateLimiter(
  options: EnforceIpRateLimitOptions,
): Promise<RateLimiterService | null> {
  if (options.rateLimiterService !== undefined) {
    return options.rateLimiterService
  }
  if (options.container !== undefined && options.container !== null) {
    return resolveRateLimiterService(options)
  }
  const existing = resolveRateLimiterService(options)
  if (existing) return existing
  try {
    const { getCachedRateLimiterService } = await import('@open-mercato/core/bootstrap')
    return getCachedRateLimiterService()
  } catch (error) {
    try {
      reportTelemetryError(error, {
        module: 'api_docs',
        code: 'api_docs.rate_limiter_bootstrap_failed',
      })
    } catch {
      // Telemetry failures must never disrupt public documentation handling.
    }
    return null
  }
}

/**
 * Enforces per-client-address rate limiting on public API docs endpoints with
 * a shared `'global'` fallback bucket whenever no trusted client IP can be
 * determined (for example when `RATE_LIMIT_TRUST_PROXY_DEPTH=0` or forwarding
 * headers are absent).
 */
export async function enforceApiDocsRateLimit(
  req: Request,
  options: EnforceIpRateLimitOptions = {},
): Promise<NextResponse | null> {
  if (consumeInternalApiDocsFetchToken(req.headers.get(API_DOCS_INTERNAL_FETCH_HEADER))) {
    return null
  }
  const rateLimiterService = await resolveApiDocsRateLimiter(options)

  return enforceIpRateLimit(req, getApiDocsRateLimitConfig(), {
    fallbackKey: RATE_LIMIT_FALLBACK_KEY,
    telemetryModule: 'api_docs',
    telemetryCode: 'api_docs.rate_limit_failed',
    ...options,
    rateLimiterService,
  })
}

/**
 * The Explorer renders server-side and needs the visitor's session to receive
 * the full document, but `resolveApiDocsBaseUrl()` is operator-configurable —
 * so the session cookie only travels when the export route lives on the very
 * origin that served the page.
 */
export function resolveForwardableCookieHeader(
  targetUrl: string,
  requestHeaders: Pick<Headers, 'get'>,
): string | null {
  const cookieHeader = requestHeaders.get('cookie')
  if (!cookieHeader) return null
  const host = requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host')
  if (!host) return null
  const protocol = requestHeaders.get('x-forwarded-proto') ?? 'https'
  try {
    const target = new URL(targetUrl)
    const origin = new URL(`${protocol}://${host}`)
    return target.origin === origin.origin ? cookieHeader : null
  } catch {
    return null
  }
}

/**
 * Returns true when `baseUrl` targets the same deployment that is rendering
 * `/docs/api`, so the page can safely reuse the in-process OpenAPI document
 * cache instead of re-fetching a different host.
 */
export function isLocalApiDocsBaseUrl(
  baseUrl: string,
  requestHeaders: Pick<Headers, 'get'>,
): boolean {
  if (!process.env.NEXT_PUBLIC_API_BASE_URL) return true
  const host = requestHeaders.get('x-forwarded-host') ?? requestHeaders.get('host')
  if (!host) return false
  try {
    const target = new URL(baseUrl)
    return target.host.toLowerCase() === host.trim().toLowerCase()
  } catch {
    return false
  }
}

export type ApiDocsDocumentInput = {
  modules: Module[]
  apiRoutes: ApiRouteManifestEntry[]
  includeAccessControlMetadata: boolean
}

export type ApiDocsCacheKeyInput = {
  includeAccessControlMetadata: boolean
  locale: string
  baseUrl: string
  title: string
  description: string
  serverDescription: string
}

function formatApiDocsCacheKey(key: ApiDocsCacheKeyInput): string {
  return JSON.stringify([
    key.includeAccessControlMetadata ? 'acl' : 'public',
    key.locale,
    key.baseUrl,
    key.title,
    key.description,
    key.serverDescription,
  ])
}

function fingerprintModules(modules: Module[]): string {
  const cached = moduleFingerprintMemo.get(modules)
  if (cached) return cached
  const hash = createHash('sha256')
  hash.update(`m:${modules.length}\0`)
  for (const mod of modules) {
    hash.update(`${mod.id}\0`)
    const apis = mod.apis ?? []
    hash.update(`a:${apis.length}\0`)
    for (const api of apis) {
      if ('handlers' in api) {
        const methods = Object.keys(api.handlers ?? {})
          .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
          .join(',')
        const meta = api.metadata ? JSON.stringify(api.metadata) : ''
        hash.update(`r:${api.path}:${methods}:${api.docs ? '1' : '0'}:${meta}\0`)
      } else {
        const meta = api.metadata ? JSON.stringify(api.metadata) : ''
        hash.update(`l:${api.method}:${api.path}:${api.docs ? '1' : '0'}:${meta}\0`)
      }
    }
  }
  const digest = hash.digest('hex')
  moduleFingerprintMemo.set(modules, digest)
  return digest
}

function fingerprintApiRoutes(apiRoutes: ApiRouteManifestEntry[]): string {
  const cached = apiRoutesFingerprintMemo.get(apiRoutes)
  if (cached) return cached
  const hash = createHash('sha256')
  hash.update(`ar:${apiRoutes.length}\0`)
  for (const route of apiRoutes) {
    const methods = Array.isArray(route.methods) ? route.methods.join(',') : ''
    hash.update(`${route.moduleId}:${route.kind}:${route.method ?? ''}:${route.path}:${methods}\0`)
  }
  const digest = hash.digest('hex')
  apiRoutesFingerprintMemo.set(apiRoutes, digest)
  return digest
}

function fingerprintDocumentSources(modules: Module[], apiRoutes: ApiRouteManifestEntry[]): string {
  return `${fingerprintModules(modules)}:${fingerprintApiRoutes(apiRoutes)}`
}

function readCacheEntry(store: ApiDocsCacheStore, cacheKey: string): ApiDocsCacheEntry | undefined {
  const entry = store.entries.get(cacheKey)
  if (!entry) return undefined
  // Refresh LRU order on read.
  store.entries.delete(cacheKey)
  store.entries.set(cacheKey, entry)
  return entry
}

function writeCacheEntry(store: ApiDocsCacheStore, cacheKey: string, entry: ApiDocsCacheEntry): void {
  store.entries.delete(cacheKey)
  store.entries.set(cacheKey, entry)
  while (store.entries.size > API_DOCS_CACHE_MAX_ENTRIES) {
    const oldestKey = store.entries.keys().next().value
    if (oldestKey === undefined) break
    store.entries.delete(oldestKey)
  }
}

export async function resolveApiDocsCacheKeyInput(
  includeAccessControlMetadata: boolean,
): Promise<ApiDocsCacheKeyInput> {
  const translations = await resolveTranslations()
  const rawLocale = (translations as { locale?: unknown } | null | undefined)?.locale
  const locale = typeof rawLocale === 'string' && rawLocale.trim().length > 0 ? rawLocale.trim() : 'default'
  const t = translations.t
  const baseUrl = resolveApiDocsBaseUrl()
  return {
    includeAccessControlMetadata: Boolean(includeAccessControlMetadata),
    locale,
    baseUrl,
    title: t('api.docs.title', 'Open Mercato API'),
    description: t('api.docs.description', 'Auto-generated OpenAPI definition for all enabled modules.'),
    serverDescription: t('api.docs.serverDescription', 'Default environment'),
  }
}

export function getCachedApiDocsOpenApiDocument(key: ApiDocsCacheKeyInput): OpenApiDocument | null {
  const store = getApiDocsCacheStore()
  const entry = readCacheEntry(store, formatApiDocsCacheKey(key))
  return entry ? entry.doc : null
}

export function cacheApiDocsOpenApiDocument(key: ApiDocsCacheKeyInput, doc: OpenApiDocument): void {
  const store = getApiDocsCacheStore()
  const cacheKey = formatApiDocsCacheKey(key)
  if (store.entries.has(cacheKey)) return
  writeCacheEntry(store, cacheKey, {
    doc,
    json: null,
    markdown: null,
    sourceFingerprint: null,
  })
}

/**
 * The docs export routes stay publicly reachable, so the ACL metadata they
 * carry (`Requires features/roles`, `x-require-features`, `x-require-roles`)
 * is only rendered for authenticated staff callers. Anonymous callers get the
 * same document with those identifiers stripped.
 */
export async function shouldExposeAccessControlMetadata(req: Request): Promise<boolean> {
  try {
    return Boolean(await getAuthFromRequest(req))
  } catch {
    return false
  }
}

async function resolveOrBuildApiDocsEntry(input: ApiDocsDocumentInput): Promise<{
  entry: ApiDocsCacheEntry
  cacheKey: string
  sourceFingerprint: string
  generation: number
}> {
  const keyInput = await resolveApiDocsCacheKeyInput(input.includeAccessControlMetadata)
  const cacheKey = formatApiDocsCacheKey(keyInput)
  const sourceFingerprint = fingerprintDocumentSources(input.modules, input.apiRoutes)
  const store = getApiDocsCacheStore()

  const cached = readCacheEntry(store, cacheKey)
  if (cached && cached.sourceFingerprint === sourceFingerprint) {
    return { entry: cached, cacheKey, sourceFingerprint, generation: store.generation }
  }

  const flightKey = `${cacheKey}\0${sourceFingerprint}`
  const existingFlight = store.inFlightDocs.get(flightKey)
  if (existingFlight) {
    const entry = await existingFlight
    return { entry, cacheKey, sourceFingerprint, generation: store.generation }
  }

  const buildGeneration = store.generation
  const buildPromise = (async (): Promise<ApiDocsCacheEntry> => {
    const docModules = await attachOpenApiDocsToModules(input.modules, input.apiRoutes)
    const rawDoc = buildOpenApiDocument(docModules, {
      title: keyInput.title,
      version: APP_VERSION,
      description: keyInput.description,
      servers: [{ url: keyInput.baseUrl, description: keyInput.serverDescription }],
      baseUrlForExamples: keyInput.baseUrl,
      defaultSecurity: ['bearerAuth'],
      includeAccessControlMetadata: keyInput.includeAccessControlMetadata,
    })
    const doc = sanitizeOpenApiDocument(rawDoc)
    const entry: ApiDocsCacheEntry = {
      doc,
      json: null,
      markdown: null,
      sourceFingerprint,
    }
    if (store.generation === buildGeneration) {
      writeCacheEntry(store, cacheKey, entry)
    }
    return entry
  })()

  store.inFlightDocs.set(flightKey, buildPromise)
  try {
    const entry = await buildPromise
    return { entry, cacheKey, sourceFingerprint, generation: buildGeneration }
  } finally {
    if (store.inFlightDocs.get(flightKey) === buildPromise) {
      store.inFlightDocs.delete(flightKey)
    }
  }
}

export async function buildApiDocsOpenApiDocument(
  input: ApiDocsDocumentInput,
): Promise<OpenApiDocument> {
  const { entry } = await resolveOrBuildApiDocsEntry(input)
  return entry.doc
}

export async function buildApiDocsOpenApiJson(
  input: ApiDocsDocumentInput,
): Promise<string> {
  const { entry } = await resolveOrBuildApiDocsEntry(input)
  if (entry.json === null) {
    entry.json = JSON.stringify(entry.doc)
  }
  return entry.json
}

export async function buildApiDocsMarkdown(
  input: ApiDocsDocumentInput,
): Promise<string> {
  const { entry, cacheKey, sourceFingerprint, generation } = await resolveOrBuildApiDocsEntry(input)
  if (entry.markdown !== null) {
    return entry.markdown
  }

  const store = getApiDocsCacheStore()
  const flightKey = `${cacheKey}\0${sourceFingerprint}`
  const existingFlight = store.inFlightMarkdown.get(flightKey)
  if (existingFlight) {
    return existingFlight
  }

  const renderPromise = Promise.resolve().then(() => {
    const markdown = generateMarkdownFromOpenApi(entry.doc)
    if (store.generation === generation) {
      entry.markdown = markdown
    }
    return markdown
  })

  store.inFlightMarkdown.set(flightKey, renderPromise)
  try {
    return await renderPromise
  } finally {
    if (store.inFlightMarkdown.get(flightKey) === renderPromise) {
      store.inFlightMarkdown.delete(flightKey)
    }
  }
}
