import { headers } from 'next/headers'
import ApiDocsExplorer from './Explorer'
import { resolveApiDocsBaseUrl } from '@open-mercato/core/modules/api_docs/lib/resources'
import {
  API_DOCS_INTERNAL_FETCH_HEADER,
  cacheApiDocsOpenApiDocument,
  enforceApiDocsRateLimit,
  getCachedApiDocsOpenApiDocument,
  isLocalApiDocsBaseUrl,
  issueInternalApiDocsFetchToken,
  resolveApiDocsCacheKeyInput,
  resolveForwardableCookieHeader,
  shouldExposeAccessControlMetadata,
} from '@open-mercato/core/modules/api_docs/lib/document'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  RATE_LIMIT_ERROR_FALLBACK,
  RATE_LIMIT_ERROR_KEY,
  TEST_RATE_LIMIT_HEADER,
} from '@open-mercato/shared/lib/ratelimit/helpers'
import { APP_VERSION } from '@open-mercato/shared/lib/version'
import type { OpenApiDocument } from '@open-mercato/shared/lib/openapi'

type ExplorerOperation = {
  id: string
  path: string
  method: string
  tag: string
  summary?: string
  description?: string
  operation: any
}

function collectOperations(doc: any): ExplorerOperation[] {
  const operations: ExplorerOperation[] = []
  const paths = Object.keys(doc.paths ?? {}).sort((a, b) => a.localeCompare(b))
  for (const path of paths) {
    const methodEntries = Object.entries(doc.paths[path] ?? {})
    for (const [method, operation] of methodEntries) {
      const methodUpper = method.toUpperCase()
      const op = (operation ?? {}) as { summary?: unknown; description?: unknown; tags?: unknown }
      const summary: string | undefined = typeof op.summary === 'string' ? op.summary : undefined
      const description: string | undefined = typeof op.description === 'string' ? op.description : undefined
      const tag = Array.isArray(op.tags) && typeof op.tags[0] === 'string' ? op.tags[0] : 'General'
      operations.push({
        id: `${methodUpper}-${path.replace(/[^\w]+/g, '-')}`,
        path,
        method: methodUpper,
        tag,
        summary,
        description,
        operation,
      })
    }
  }
  return operations
}

function buildTagOrder(doc: any, operations: ExplorerOperation[]): string[] {
  const fromDoc = Array.isArray(doc.tags) ? doc.tags.map((tag: any) => tag?.name).filter(Boolean) : []
  const fromOps = Array.from(new Set(operations.map((operation) => operation.tag)))
  const order: string[] = []
  for (const tag of [...fromDoc, ...fromOps]) {
    if (typeof tag !== 'string') continue
    if (!order.includes(tag)) order.push(tag)
  }
  return order
}

function safeRequestUrl(baseUrl: string, suffix: string): string {
  try {
    return new URL(`${baseUrl.replace(/\/+$/, '')}${suffix}`).toString()
  } catch {
    return `http://localhost/api${suffix}`
  }
}

function buildRateLimitHeaders(requestHeaders: Pick<Headers, 'get'>): HeadersInit {
  const forwarded: Record<string, string> = {}
  for (const name of ['x-forwarded-for', 'x-real-ip', TEST_RATE_LIMIT_HEADER]) {
    const value = requestHeaders.get(name)
    if (value) forwarded[name] = value
  }
  return forwarded
}

function createFallbackDocument(baseUrl: string, title: string, description: string, serverDescription: string): OpenApiDocument {
  return {
    openapi: '3.1.0',
    info: {
      title,
      version: APP_VERSION,
      description,
    },
    servers: [{ url: baseUrl, description: serverDescription }],
    paths: {},
  }
}

export default async function ApiDocsViewerPage() {
  const baseUrl = resolveApiDocsBaseUrl()
  const requestHeaders = await headers()

  const rateLimitResponse = await enforceApiDocsRateLimit(
    new Request(safeRequestUrl(baseUrl, '/docs/openapi'), {
      headers: buildRateLimitHeaders(requestHeaders),
    }),
  )
  if (rateLimitResponse) {
    const translations = await resolveTranslations().catch(() => null)
    const title = translations?.t('api.docs.title', 'Open Mercato API') ?? 'Open Mercato API'
    const message = translations?.t(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK) ?? RATE_LIMIT_ERROR_FALLBACK
    return (
      <main className="flex min-h-screen items-center justify-center bg-background px-6 py-12 text-foreground">
        <div className="max-w-md rounded-lg border border-border bg-card p-6 text-center shadow-sm">
          <h1 className="text-lg font-semibold">{title}</h1>
          <p className="mt-2 text-sm text-muted-foreground">{message}</p>
        </div>
      </main>
    )
  }

  const forwardedCookie = resolveForwardableCookieHeader(baseUrl, requestHeaders)
  const includeAccessControlMetadata = forwardedCookie
    ? await shouldExposeAccessControlMetadata(
        new Request(safeRequestUrl(baseUrl, '/docs/openapi'), {
          headers: { cookie: forwardedCookie },
        }),
      )
    : false

  const cacheKeyInput = await resolveApiDocsCacheKeyInput(includeAccessControlMetadata)
  const isLocal = isLocalApiDocsBaseUrl(baseUrl, requestHeaders)
  let doc: OpenApiDocument | null = isLocal ? getCachedApiDocsOpenApiDocument(cacheKeyInput) : null

  if (!doc) {
    const fetchHeaders: Record<string, string> = {}
    if (forwardedCookie) fetchHeaders.cookie = forwardedCookie
    if (cacheKeyInput.locale && cacheKeyInput.locale !== 'default') {
      fetchHeaders['accept-language'] = cacheKeyInput.locale
    }
    if (isLocal) {
      fetchHeaders[API_DOCS_INTERNAL_FETCH_HEADER] = issueInternalApiDocsFetchToken()
    }
    const response = await fetch(`${baseUrl}/docs/openapi`, {
      cache: 'no-store',
      headers: Object.keys(fetchHeaders).length > 0 ? fetchHeaders : undefined,
    })
    if (response.ok) {
      const fetchedDoc = (await response.json()) as OpenApiDocument
      if (isLocal) {
        cacheApiDocsOpenApiDocument(cacheKeyInput, fetchedDoc)
      }
      doc = fetchedDoc
    } else {
      doc = createFallbackDocument(
        baseUrl,
        cacheKeyInput.title,
        cacheKeyInput.description,
        cacheKeyInput.serverDescription,
      )
    }
  }

  const operations = collectOperations(doc)
  const tagOrder = buildTagOrder(doc, operations)

  return (
    <ApiDocsExplorer
      title={doc.info?.title ?? 'Open Mercato API'}
      version={doc.info?.version ?? APP_VERSION}
      description={doc.info?.description}
      operations={operations}
      tagOrder={tagOrder}
      servers={doc.servers ?? []}
      docsUrl="https://docs.openmercato.com"
      jsonSpecUrl="/api/docs/openapi"
      markdownSpecUrl="/api/docs/markdown"
    />
  )
}
