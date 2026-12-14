import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test'
import { z } from 'zod'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { loginAs } from './helpers/evalReportFixtures'
import {
  configureWebSearchProviders,
  createWebSearchTenant,
  readWebSearchSettings,
  startWebSearchProviders,
  WEB_SEARCH_PREVIEW,
  WEB_SEARCH_SETTINGS,
} from './helpers/webSearchPreviewFixtures'

type PreviewFixture = {
  tenant: Awaited<ReturnType<typeof createWebSearchTenant>>
  providers: Awaited<ReturnType<typeof startWebSearchProviders>>
}

const previewResponseSchema = z.object({
  query: z.string(),
  fused: z.array(z.object({ url: z.string() })),
  byAdapter: z.array(z.object({ adapterId: z.string(), results: z.array(z.object({ url: z.string() })) })),
  diagnostics: z.object({
    adapters: z.array(z.object({ id: z.string(), status: z.string(), reason: z.string().optional() })),
  }),
})

type PreviewResponse = z.infer<typeof previewResponseSchema>

const test = base.extend<{ webSearch: PreviewFixture }>({
  webSearch: async ({ request }, use) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const instance = await readWebSearchSettings(request, superadminToken)
    test.skip(
      !instance.guardrails.allowPrivateHosts.includes('127.0.0.1'),
      'Start the isolated app with OM_WEB_SEARCH_ALLOW_PRIVATE_HOSTS=127.0.0.1 to allow disposable provider receivers',
    )
    const providers = await startWebSearchProviders()
    let tenant: PreviewFixture['tenant'] | null = null
    try {
      tenant = await createWebSearchTenant(request, superadminToken)
      await use({ tenant, providers })
    } finally {
      try {
        await tenant?.cleanup()
      } finally {
        await providers.close()
      }
    }
  },
})

async function openPreview(
  page: Page,
  request: APIRequestContext,
  fixture: PreviewFixture,
  adapterIds = ['tavily', 'firecrawl'],
  legacy = false,
) {
  await configureWebSearchProviders(request, fixture.tenant.token, fixture.providers.origin, legacy)
  await acknowledgeGlobalNotices(page)
  await loginAs(page, fixture.tenant.email, fixture.tenant.password)
  await page.goto('/backend/settings/web-search')
  for (const id of adapterIds) {
    await page.getByRole('group', { name: id, exact: true }).getByRole('switch').click()
  }
  const saved = page.waitForResponse((response) =>
    response.url().endsWith(WEB_SEARCH_SETTINGS) && response.request().method() === 'PUT',
  )
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await save.click()
  expect((await saved).status()).toBe(200)
  await expect(save).toBeDisabled()
  await page.reload()
  for (const id of adapterIds) {
    await expect(page.getByRole('group', { name: id, exact: true }).getByRole('switch')).toBeChecked()
  }
  const settings = await readWebSearchSettings(request, fixture.tenant.token)
  expect(settings.policy.lastResort).toBeNull()
  expect(settings.policy.adapters.filter((entry) => entry.enabled).map((entry) => entry.id).sort())
    .toEqual([...adapterIds].sort())
  expect(settings.guardrails.maxFetchBytes).toBe(128 * 1024)
  expect(settings.installed.find((entry) => entry.id === 'firecrawl')?.options).not.toHaveProperty('includeContent')
}

async function compare(page: Page): Promise<PreviewResponse> {
  await page.getByRole('textbox', { name: 'A query to compare, e.g. best CRM for small teams' })
    .fill('provider fixture preview')
  const compared = page.waitForResponse((response) =>
    response.url().endsWith(WEB_SEARCH_PREVIEW) && response.request().method() === 'POST',
  )
  const button = page.getByRole('button', { name: 'Compare', exact: true })
  await button.click()
  const response = await compared
  expect(response.status()).toBe(200)
  const result = previewResponseSchema.parse(JSON.parse(await response.text()))
  expect(result.query).toBe('provider fixture preview')
  await expect(button).toBeEnabled()
  return result
}

function expectStatuses(result: PreviewResponse, adapterIds: string[], status: string) {
  expect(result.diagnostics.adapters).toHaveLength(adapterIds.length)
  expect(result.diagnostics.adapters).toEqual(expect.arrayContaining(
    adapterIds.map((id) => expect.objectContaining({ id, status })),
  ))
}

async function expectLargeResults(page: Page, result: PreviewResponse) {
  expectStatuses(result, ['tavily', 'firecrawl'], 'ok')
  expect(result.byAdapter).toHaveLength(2)
  for (const entry of result.byAdapter) expect(entry.results).toHaveLength(10)
  await expect(page.getByRole('link', { name: /^Tavily fixture \d+$/ })).toHaveCount(10)
  await expect(page.getByRole('link', { name: /^Firecrawl fixture \d+$/ })).toHaveCount(10)
}

test.describe('TC-AGENT-WEBSEARCH-003: provider byte-cap preview', () => {
  test('saved providers compare JSON larger than the page-fetch limit', async ({ page, request, webSearch }) => {
    expect(webSearch.providers.payloadBytes.tavily).toBeGreaterThan(128 * 1024)
    expect(webSearch.providers.payloadBytes.firecrawl).toBeGreaterThan(128 * 1024)
    await openPreview(page, request, webSearch)
    await expectLargeResults(page, await compare(page))
    expect([...webSearch.providers.requests].sort()).toEqual(['/firecrawl/v2/search', '/tavily/search'])
  })

  test('shows bounded truncation and empty diagnostics, then recovers on the same query', async ({ page, request, webSearch }) => {
    await openPreview(page, request, webSearch)
    webSearch.providers.setMode('oversized')
    const truncated = await compare(page)
    expectStatuses(truncated, ['tavily', 'firecrawl'], 'error')
    expect(truncated.byAdapter).toEqual([])
    expect(truncated.fused).toEqual([])
    for (const provider of ['Tavily', 'Firecrawl']) {
      await expect(page.getByText(`${provider} response exceeded the HTTP byte limit and was truncated`, { exact: true }))
        .toBeVisible()
    }

    webSearch.providers.setMode('empty')
    const empty = await compare(page)
    expectStatuses(empty, ['tavily', 'firecrawl'], 'empty')
    expect(empty.byAdapter).toEqual([])
    expect(empty.fused).toEqual([])
    await expect(page.getByText('empty', { exact: true })).toHaveCount(2)
    await expect(page.getByText(/was truncated/)).toHaveCount(0)
    await expect(page.getByRole('link', { name: /^(Tavily|Firecrawl) fixture/ })).toHaveCount(0)

    webSearch.providers.setMode('large')
    await expectLargeResults(page, await compare(page))
    await expect(page.getByText(/was truncated/)).toHaveCount(0)
    expect(webSearch.providers.requests).toHaveLength(6)
  })

  test('compares a custom Firecrawl provider supporting only v1', async ({ page, request, webSearch }) => {
    await openPreview(page, request, webSearch, ['firecrawl'], true)
    const result = await compare(page)
    expectStatuses(result, ['firecrawl'], 'ok')
    expect(result.byAdapter).toHaveLength(1)
    expect(result.byAdapter[0]?.results).toHaveLength(10)
    await expect(page.getByRole('link', { name: /^Firecrawl fixture \d+$/ })).toHaveCount(10)
    await expect(page.getByRole('link', { name: /^Tavily fixture \d+$/ })).toHaveCount(0)
    expect(webSearch.providers.requests).toEqual(['/legacy/v2/search', '/legacy/v1/search'])
  })
})
