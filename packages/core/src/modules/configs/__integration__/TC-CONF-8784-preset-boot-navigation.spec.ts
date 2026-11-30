import { expect, test, type Page, type Request } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { login } from '@open-mercato/core/helpers/integration/auth'
import type { BackendChromePayload } from '@open-mercato/shared/modules/navigation/backendChrome'

export const integrationMeta = { requiredEnvVars: ['OM_PRESET_BOOT'] }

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

async function crawlPage(page: Page, paths: string[], appOrigin: string): Promise<string[]> {
  const errors: string[] = []
  const pendingRequests = new Set<Request>()
  let currentPath = ''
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
  page.on('requestfailed', requestDone)
  page.on('response', (response) => {
    if (isAppApi(response.url()) && (response.status() === 404 || response.status() >= 500)) {
      errors.push(`${currentPath}: HTTP ${response.status()} ${new URL(response.url()).pathname}`)
    }
    if (response.headers()['content-type']?.includes('text/event-stream')) requestDone(response.request())
  })
  page.on('pageerror', (error) => errors.push(`${currentPath}: ${error.message}`))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    if (new URL(message.location().url || '/', appOrigin).pathname === '/favicon.ico'
      && message.text().includes('Failed to load resource:')) return
    errors.push(`${currentPath}: console: ${message.text()}`)
  })

  for (const path of paths) {
    currentPath = path
    lastRequestActivity = Date.now()
    try {
      const response = await page.goto(path, { waitUntil: 'load' })
      if (!response?.ok()) errors.push(`${path}: document status ${response?.status() ?? 'missing'}`)
      if (!new URL(page.url()).pathname.startsWith('/backend')) {
        errors.push(`${path}: redirected to ${new URL(page.url()).pathname}`)
      }
      await expect.poll(
        () => !pendingRequests.size && Date.now() - lastRequestActivity >= 250,
        { timeout: 4_000 },
      ).toBe(true)
    } catch (error) {
      errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return errors
}

test('opens every enabled sidebar, settings, and profile destination on the preset', async ({ page, request, baseURL }) => {
  test.slow()
  if (!baseURL) throw new Error('Preset boot requires a base URL')
  const appOrigin = new URL(baseURL).origin
  const token = await getAuthToken(request, 'admin')
  const nav = await apiRequest(request, 'GET', '/api/auth/admin/nav', { token })
  expect(nav.status()).toBe(200)
  const chrome = await nav.json() as BackendChromePayload
  const items = [...chrome.groups, ...chrome.settingsSections, ...chrome.profileSections].flatMap<NavigationItem>((group) => group.items)
  const paths = [...new Set(navigationPaths(items, appOrigin))]
  expect(paths.length).toBeGreaterThan(0)
  await login(page, 'admin')

  const workerCount = Math.min(paths.length, 4)
  const errors = await Promise.all(Array.from({ length: workerCount }, async (_, index) => {
    const tab = await page.context().newPage()
    try {
      return await crawlPage(tab, paths.filter((_, position) => position % workerCount === index), appOrigin)
    } finally {
      await tab.close()
    }
  }))
  expect(errors.flat(), `Backend crawl failures:\n${errors.flat().join('\n')}`).toEqual([])
})
