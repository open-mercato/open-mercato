import { expect, test, type BrowserContext, type Page, type Request } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import type { BackendChromePayload } from '@open-mercato/shared/modules/navigation/backendChrome'

export const integrationMeta = { requiredEnvVars: ['OM_PRESET_BOOT'] }

const CRAWL_BATCHES = 8
const CRAWL_CONCURRENCY = 4
const NAVIGATION_TIMEOUT_MS = 10_000
const API_SETTLE_TIMEOUT_MS = 8_000
const API_IDLE_WINDOW_MS = 500

type NavigationItem = {
  href?: string
  enabled?: boolean
  hidden?: boolean
  children?: NavigationItem[]
}

function navigationPaths(items: NavigationItem[], appOrigin: string): string[] {
  return items.flatMap((item) => {
    if (item.hidden || item.enabled === false) return []
    const url = item.href ? new URL(item.href, appOrigin) : undefined
    const path = url?.origin === appOrigin && /^\/backend(?:\/|$)/.test(url.pathname)
      ? [`${url.pathname}${url.search}`]
      : []
    return [...path, ...navigationPaths(item.children ?? [], appOrigin)]
  })
}

async function crawlPage(page: Page, path: string, appOrigin: string): Promise<string[]> {
  const errors: string[] = []
  const pendingRequests = new Set<Request>()
  let lastRequestActivity = Date.now()
  const isAppApi = (value: string) => {
    const url = new URL(value)
    return url.origin === appOrigin && url.pathname.startsWith('/api/')
  }
  function requestDone(request: Request) {
    if (pendingRequests.delete(request)) lastRequestActivity = Date.now()
  }
  page.on('request', (request) => {
    if (!isAppApi(request.url()) || request.resourceType() === 'eventsource') return
    pendingRequests.add(request)
    lastRequestActivity = Date.now()
  })
  page.on('requestfinished', requestDone)
  page.on('requestfailed', (request) => {
    requestDone(request)
    const failure = request.failure()?.errorText
    if (isAppApi(request.url()) && failure && failure !== 'net::ERR_ABORTED') {
      errors.push(`${path}: ${failure} ${new URL(request.url()).pathname}`)
    }
  })
  page.on('response', (response) => {
    if (isAppApi(response.url()) && (response.status() === 404 || response.status() >= 500)) {
      errors.push(`${path}: HTTP ${response.status()} ${new URL(response.url()).pathname}`)
    }
    if (response.headers()['content-type']?.includes('text/event-stream')) requestDone(response.request())
  })
  page.on('pageerror', (error) => errors.push(`${path}: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() !== 'error' || message.text() === 'Failed to load resource: net::ERR_ABORTED') return
    if (new URL(message.location().url || '/', appOrigin).pathname === '/favicon.ico'
      && message.text().includes('Failed to load resource:')) return
    errors.push(`${path}: console: ${message.text()}`)
  })

  try {
    const response = await page.goto(path, { waitUntil: 'load', timeout: NAVIGATION_TIMEOUT_MS })
    if (!response?.ok()) errors.push(`${path}: document status ${response?.status() ?? 'missing'}`)
    if (!new URL(page.url()).pathname.startsWith('/backend')) {
      errors.push(`${path}: redirected to ${new URL(page.url()).pathname}`)
    }
    lastRequestActivity = Date.now()
    await expect.poll(
      () => !pendingRequests.size && Date.now() - lastRequestActivity >= API_IDLE_WINDOW_MS,
      { timeout: API_SETTLE_TIMEOUT_MS },
    ).toBe(true)
  } catch (error) {
    const pending = [...pendingRequests].map((request) => new URL(request.url()).pathname)
    errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}${pending.length ? ` (pending APIs: ${pending.join(', ')})` : ''}`)
  }
  return errors
}

async function crawlPaths(context: BrowserContext, paths: string[], appOrigin: string): Promise<string[]> {
  const workerCount = Math.min(paths.length, CRAWL_CONCURRENCY)
  const errors = await Promise.all(Array.from({ length: workerCount }, async (_, workerIndex) => {
    const workerErrors: string[] = []
    for (let pathIndex = workerIndex; pathIndex < paths.length; pathIndex += workerCount) {
      const tab = await context.newPage()
      try {
        workerErrors.push(...await crawlPage(tab, paths[pathIndex], appOrigin))
      } finally {
        await tab.close()
      }
    }
    return workerErrors
  }))
  return errors.flat()
}

for (let batch = 0; batch < CRAWL_BATCHES; batch += 1) {
  test(`opens backend navigation destinations on the preset (batch ${batch + 1}/${CRAWL_BATCHES})`, async ({ page, request, baseURL }) => {
    test.slow()
    if (!baseURL) throw new Error('Preset boot requires a base URL')
    const appOrigin = new URL(baseURL).origin
    const token = await getAuthToken(request, 'admin')
    const nav = await apiRequest(request, 'GET', '/api/auth/admin/nav', { token })
    expect(nav.status()).toBe(200)
    const chrome = await nav.json() as BackendChromePayload
    const items = [...chrome.groups, ...chrome.settingsSections, ...chrome.profileSections].flatMap<NavigationItem>((group) => group.items)
    const paths = [...new Set(navigationPaths(items, appOrigin))].sort()
    expect(paths.length).toBeGreaterThan(0)
    const batchPaths = paths.filter((_, index) => index % CRAWL_BATCHES === batch)
    if (batchPaths.length === 0) return

    await login(page, 'admin')
    const errors = await crawlPaths(page.context(), batchPaths, appOrigin)
    expect(errors, `Backend crawl failures:\n${errors.join('\n')}`).toEqual([])
  })
}
