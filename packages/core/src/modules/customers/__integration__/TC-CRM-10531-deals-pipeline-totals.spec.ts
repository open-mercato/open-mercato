import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createDealFixture,
  createPipelineFixture,
  createPipelineStageFixture,
  deleteEntityByBody,
  deleteEntityIfExists,
  readJsonSafe,
} from '@open-mercato/core/helpers/integration/crmFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

type AggregateStage = {
  stageId: string
  count: number
  openCount: number
  byCurrency: Array<{ currency: string; totalExact: string; count: number }>
}

type AggregateResponse = {
  baseCurrencyCode: string | null
  perStage: AggregateStage[]
}

const DEALS_PATH = '/api/customers/deals'
const AGGREGATE_PATH = `${DEALS_PATH}/aggregate`
const STAGES_PATH = '/api/customers/pipeline-stages'
const PIPELINES_PATH = '/api/customers/pipelines'

async function readAggregate(
  request: APIRequestContext,
  token: string,
  params: Record<string, string>,
): Promise<AggregateResponse> {
  const query = new URLSearchParams(params).toString()
  const response = await apiRequest(request, 'GET', `${AGGREGATE_PATH}?${query}`, { token })
  expect(response.status(), `${AGGREGATE_PATH}?${query}`).toBe(200)
  return (await readJsonSafe(response)) as AggregateResponse
}

async function readListTotal(
  request: APIRequestContext,
  token: string,
  params: Record<string, string>,
): Promise<number> {
  const query = new URLSearchParams({ page: '1', pageSize: '25', ...params }).toString()
  const response = await apiRequest(request, 'GET', `${DEALS_PATH}?${query}`, { token })
  expect(response.status(), `${DEALS_PATH}?${query}`).toBe(200)
  const payload = (await readJsonSafe(response)) as { total?: number }
  return payload.total ?? 0
}

test.describe('TC-CRM-10531: deals pipeline board totals match effective status filters across pages', () => {
  // Dynamic server-side `before` interceptor registration (stage-gated open default,
  // per-stage rewrites, accessTerms, feature-gated warm-cache isolation) is verified
  // in `api/deals/aggregate/__tests__/interceptors.test.ts` because interceptors are
  // compiled into the module registry rather than registered over HTTP.
  test('keeps list totals, aggregate totals, warm-cache explicit status overrides, and multi-page board counts aligned', async ({
    page,
    request,
    baseURL,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    let pipelineId: string | null = null
    let stageId: string | null = null
    const dealIds: string[] = []

    try {
      pipelineId = await createPipelineFixture(request, token, {
        name: `TC-CRM-10531 Pipeline ${stamp}`,
      })
      stageId = await createPipelineStageFixture(request, token, {
        pipelineId,
        label: `Stage ${stamp}`,
        order: 0,
      })

      // 26 open deals (spans 2 kanban pages at LANE_PAGE_SIZE=25) worth 10 USD each = 260 USD
      for (let index = 0; index < 26; index += 1) {
        dealIds.push(await createDealFixture(request, token, {
          title: `Open Deal ${stamp} ${index + 1}`,
          pipelineId,
          pipelineStageId: stageId,
          status: 'open',
          valueAmount: 10,
          valueCurrency: 'USD',
        }))
      }
      // 1 won deal worth 500 USD and 1 lost deal worth 700 USD
      dealIds.push(await createDealFixture(request, token, {
        title: `Won Deal ${stamp}`,
        pipelineId,
        pipelineStageId: stageId,
        status: 'win',
        valueAmount: 500,
        valueCurrency: 'USD',
      }))
      dealIds.push(await createDealFixture(request, token, {
        title: `Lost Deal ${stamp}`,
        pipelineId,
        pipelineStageId: stageId,
        status: 'lost',
        valueAmount: 700,
        valueCurrency: 'USD',
      }))

      // API parity checks across unfiltered, explicit open (multi-page), won, and repeated warm reads.
      const unfilteredAgg = await readAggregate(request, token, { pipelineId })
      const unfilteredListTotal = await readListTotal(request, token, { pipelineId, pipelineStageId: stageId })
      expect(unfilteredListTotal).toBe(28)
      expect(unfilteredAgg.perStage).toEqual([
        expect.objectContaining({
          stageId,
          count: 28,
          openCount: 26,
          byCurrency: [expect.objectContaining({ currency: 'USD', totalExact: '1460', count: 28 })],
        }),
      ])

      const openAgg = await readAggregate(request, token, { pipelineId, status: 'open' })
      expect(await readListTotal(request, token, { pipelineId, pipelineStageId: stageId, status: 'open' })).toBe(26)
      expect(openAgg.perStage).toEqual([
        expect.objectContaining({
          stageId,
          count: 26,
          openCount: 26,
          byCurrency: [expect.objectContaining({ currency: 'USD', totalExact: '260', count: 26 })],
        }),
      ])

      const wonAgg = await readAggregate(request, token, { pipelineId, status: 'win' })
      expect(await readListTotal(request, token, { pipelineId, pipelineStageId: stageId, status: 'win' })).toBe(1)
      expect(wonAgg.perStage).toEqual([
        expect.objectContaining({
          stageId,
          count: 1,
          openCount: 0,
          byCurrency: [expect.objectContaining({ currency: 'USD', totalExact: '500', count: 1 })],
        }),
      ])

      // Repeated read with cache warm still honors explicit status.
      const openRepeat = await readAggregate(request, token, { pipelineId, status: 'open' })
      expect(openRepeat.perStage[0]).toMatchObject({ stageId, count: 26, openCount: 26 })

      // UI verification on the deals pipeline board.
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto('/backend/customers/deals/pipeline', {
        waitUntil: 'domcontentloaded',
      })

      const main = page.getByRole('main')
      await main.getByRole('combobox').first().click()
      await page.getByRole('option', { name: `TC-CRM-10531 Pipeline ${stamp}`, exact: true }).click()
      await expect(main.getByText(`Stage ${stamp}`)).toBeVisible({ timeout: 20_000 })
      await expect(main.getByText('28 deals', { exact: true })).toBeVisible({ timeout: 15_000 })

      // Apply explicit Open status filter — board count & summary exclude Won/Lost deals.
      const statusTrigger = main.getByRole('button', { name: /^Status:/ })
      await statusTrigger.click()
      const statusPopover = page.locator('[data-slot="popover-content"]').first()
      await statusPopover.getByRole('button', { name: 'Open', exact: true }).click()
      const openAggregatePromise = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === AGGREGATE_PATH
          && new URL(response.url()).searchParams.get('pipelineId') === pipelineId
          && new URL(response.url()).searchParams.getAll('status').includes('open'),
      )
      await statusPopover.getByRole('button', { name: 'Apply', exact: true }).click()
      await expect(openAggregatePromise.then((response) => response.status())).resolves.toBe(200)
      await expect(main.getByText('26 deals', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(main.getByText(`Won Deal ${stamp}`)).toHaveCount(0)
      const loadMoreButton = main.getByRole('button', { name: `Load more deals in Stage ${stamp}` })
      await expect(loadMoreButton).toBeVisible({ timeout: 10_000 })
      await loadMoreButton.click()
      await expect(loadMoreButton).toHaveCount(0, { timeout: 10_000 })
      await expect(main.getByText('26 deals', { exact: true })).toBeVisible()

      // Switch to explicit Won status while aggregate cache is warm.
      await statusTrigger.click()
      const wonPopover = page.locator('[data-slot="popover-content"]').first()
      await wonPopover.getByRole('button', { name: 'Open', exact: true }).click()
      await wonPopover.getByRole('button', { name: /^(Win|Won)$/ }).click()
      const wonAggregatePromise = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === AGGREGATE_PATH
          && new URL(response.url()).searchParams.get('pipelineId') === pipelineId
          && new URL(response.url()).searchParams.getAll('status').includes('win'),
      )
      await wonPopover.getByRole('button', { name: 'Apply', exact: true }).click()
      expect((await wonAggregatePromise).status()).toBe(200)
      await expect(main.getByText('1 deals', { exact: true })).toBeVisible({ timeout: 15_000 })
      await expect(main.getByText(`Won Deal ${stamp}`)).toBeVisible({ timeout: 10_000 })

      await statusTrigger.click()
      await wonPopover.getByRole('button', { name: /^(Win|Won)$/ }).click()
      await wonPopover.getByRole('button', { name: 'Apply', exact: true }).click()
      await expect(main.getByText('28 deals', { exact: true })).toBeVisible({ timeout: 15_000 })
    } finally {
      for (const id of dealIds) {
        await deleteEntityIfExists(request, token, DEALS_PATH, id).catch(() => {})
      }
      await deleteEntityByBody(request, token, STAGES_PATH, stageId).catch(() => {})
      await deleteEntityByBody(request, token, PIPELINES_PATH, pipelineId).catch(() => {})
    }
  })
})
