import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import JSZip from 'jszip'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'
import { withClient } from '@open-mercato/core/modules/core/__integration__/helpers/dbFixtures'
import { tickScheduleRunner } from './helpers/schedulerTicks'

/**
 * TC-REPORTS-048: exports and schedules with grouped Details
 * (spec `2026-12-11-reports-review-feedback-round-2.md`, P2.7).
 *
 *  1. XLSX "With details": each group row is followed by its records; the group-key cell is merged down
 *     across them (`<mergeCells>`).
 *  2. CSV "With details": records leave the group-key and measure cells blank; JSON adds `rowType`;
 *     "Aggregated" stays one row per group.
 *  3. The report page's Export menu offers "Aggregated / With details" for a grouped report with Details.
 *  4. Schedules: `exportDetails` is stored, listed and edited (API and the schedule form), and a due schedule
 *     with details is delivered by the real runner and execute workers.
 *
 * The ephemeral app runs the queue workers but not the scheduler (`AUTO_SPAWN_SCHEDULER=false`), so the
 * test sends the runner tick the scheduler would send (`helpers/schedulerTicks.ts`).
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type ScheduleItem = { id: string; exportDetails?: boolean; name: string }

const DELIVERY_TIMEOUT = 60_000

test.describe('TC-REPORTS-048: exports and schedules with details', () => {
  test.describe.configure({ timeout: 300_000, retries: 0 })
  const source = `qa-det-048-${Date.now().toString(36)}`
  const name = (key: string) => `TC048 ${key} ${source}`
  let token = ''
  let folderId = ''
  let reportId = ''
  let scheduleId = ''
  const dealIds: string[] = []

  const DEALS = [
    { key: 'open-1', status: 'open', valueAmount: 100 },
    { key: 'open-2', status: 'open', valueAmount: 200 },
    { key: 'won-1', status: 'won', valueAmount: 300 },
  ] as const

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((folder) => folder.kind === 'private' && folder.ownedByViewer)!.id
    for (const deal of DEALS) {
      const { key, ...data } = deal
      const response = await apiRequest(request, 'POST', '/api/customers/deals', { token, data: { title: name(key), source, valueCurrency: 'USD', ...data } })
      expect(response.ok(), `deal ${key}: ${await response.text()}`).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: name('by status'),
        type: 'grouped',
        datasetId: 'customers.deals',
        definition: {
          type: 'grouped',
          fields: ['title'],
          groupBy: ['status'],
          measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
          filters: [{ kind: 'literal', field: 'source', op: 'eq', value: source }],
          sort: [{ field: 'status', dir: 'asc' }],
        },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    if (scheduleId) await apiRequest(request, 'DELETE', `/api/reports/schedules?id=${scheduleId}`, { token }).catch(() => undefined)
    if (reportId) await deleteEntityByBody(request, token, '/api/reports/reports', reportId).catch(() => undefined)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id).catch(() => undefined)
  })

  const exportFile = async (request: APIRequestContext, format: string, details: boolean) => {
    const response = await apiRequest(request, 'POST', `/api/reports/reports/${reportId}/export`, {
      token,
      data: { format, timeZone: 'UTC', ...(details ? { details: true } : {}) },
    })
    expect(response.status(), `${format} export: ${response.status()}`).toBe(200)
    return Buffer.from(await response.body())
  }

  test('XLSX with details merges each group-key cell down across its records', async ({ request }) => {
    const zip = await JSZip.loadAsync(await exportFile(request, 'xlsx', true))
    const sheet = await zip.file('xl/worksheets/sheet1.xml')!.async('string')
    // Sorted by status: open (2 records) on rows 2-4, won (1 record) on rows 5-6.
    expect(sheet).toContain('<mergeCells count="2"><mergeCell ref="A2:A4"/><mergeCell ref="A5:A6"/></mergeCells>')
    for (const deal of DEALS) expect(sheet).toContain(name(deal.key))
    const aggregated = await JSZip.loadAsync(await exportFile(request, 'xlsx', false))
    const plain = await aggregated.file('xl/worksheets/sheet1.xml')!.async('string')
    expect(plain).not.toContain('<mergeCells')
    expect(plain).not.toContain(name('open-1'))
  })

  test('CSV with details leaves group cells blank; JSON adds rowType; Aggregated stays per group', async ({ request }) => {
    const csv = (await exportFile(request, 'csv', true)).toString('utf8').replace(/^﻿/, '').trim().split(/\r?\n/)
    expect(csv).toHaveLength(1 + 2 + DEALS.length)
    const [, openGroup, firstOpen, secondOpen, wonGroup, firstWon] = csv
    expect(openGroup.split(',')[0]).not.toBe('')
    expect(wonGroup.split(',')[0]).not.toBe('')
    for (const line of [firstOpen, secondOpen, firstWon]) {
      const cells = line.split(',')
      expect(cells[0], `group cell of "${line}"`).toBe('')
      expect(cells[cells.length - 1], `measure cell of "${line}"`).toBe('')
    }
    expect(firstWon).toContain(name('won-1'))

    const json = JSON.parse((await exportFile(request, 'json', true)).toString('utf8')) as unknown
    const rows = (Array.isArray(json) ? json : (json as { rows?: unknown[]; items?: unknown[] }).rows ?? (json as { items?: unknown[] }).items ?? []) as Array<Record<string, unknown>>
    expect(rows.map((row) => Object.values(row).includes('detail') ? 'detail' : 'group')).toEqual(['group', 'detail', 'detail', 'group', 'detail'])

    const aggregated = (await exportFile(request, 'csv', false)).toString('utf8').replace(/^﻿/, '').trim().split(/\r?\n/)
    expect(aggregated).toHaveLength(1 + 2)
  })

  const openReport = async (page: Page) => {
    await page.goto(`/backend/reports/${reportId}`)
    await expect(page.getByTestId('reports-result-row').first()).toBeVisible({ timeout: 30_000 })
  }

  test('the Export menu offers Aggregated / With details', async ({ page }) => {
    await login(page, 'admin')
    await openReport(page)
    await page.getByRole('button', { name: 'Export', exact: true }).click()
    await expect(page.getByTestId('reports-export-aggregated')).toHaveAttribute('aria-pressed', 'true')
    await page.getByTestId('reports-export-with-details').click()
    await expect(page.getByTestId('reports-export-with-details')).toHaveAttribute('aria-pressed', 'true')
    const exported = page.waitForRequest((req) => req.url().includes(`/api/reports/reports/${reportId}/export`) && req.method() === 'POST')
    await page.getByTestId('reports-export-csv').click()
    const body = (await exported).postDataJSON() as { format: string; details?: boolean }
    expect(body).toMatchObject({ format: 'csv', details: true })
  })

  test('a schedule stores exportDetails, the form edits it and the scheduler delivers it', async ({ page, request }) => {
    const created = await apiRequest(request, 'POST', '/api/reports/schedules', {
      token,
      data: {
        reportId,
        name: name('schedule'),
        cadence: 'daily@07:00',
        timezone: 'UTC',
        recipients: [{ type: 'email', email: `tc048-${source}@example.com` }],
        formats: ['xlsx', 'csv'],
        runAs: 'owner',
        exportDetails: true,
        enabled: true,
      },
    })
    expect(created.status(), await created.text()).toBe(201)
    scheduleId = ((await created.json()) as { id: string }).id
    const read = async () => {
      const response = await apiRequest(request, 'GET', `/api/reports/schedules?id=${scheduleId}&pageSize=1`, { token })
      return ((await response.json()) as { items: ScheduleItem[] }).items[0]
    }
    expect((await read()).exportDetails).toBe(true)

    // The form shows the option checked; unchecking it saves `exportDetails: false`, checking it again restores it.
    await login(page, 'admin')
    await page.goto(`/backend/reports/schedules/${scheduleId}`)
    const option = page.getByRole('checkbox', { name: 'With details' })
    await expect(option).toBeChecked({ timeout: 30_000 })
    await option.uncheck()
    await page.getByRole('button', { name: 'Save schedule' }).first().click()
    await expect(page.getByText('Schedule saved.').first()).toBeVisible()
    expect((await read()).exportDetails).toBe(false)
    const updated = await apiRequest(request, 'PUT', '/api/reports/schedules', { token, data: { id: scheduleId, exportDetails: true } })
    expect(updated.status(), await updated.text()).toBe(200)
    expect((await read()).exportDetails).toBe(true)

    // Due now: a runner tick runs it with details and records a completed delivery.
    const since = new Date()
    const due = await withClient((client) => client.query<{ tenant_id: string }>(
      `update reports_schedules set next_run_at = date_trunc('milliseconds', now() - interval '1 minute') where id = $1 returning tenant_id`,
      [scheduleId],
    ))
    await tickScheduleRunner(due.rows[0].tenant_id)
    await expect
      .poll(async () => withClient(async (client) => {
        const result = await client.query<{ status: string }>(
          'select status from reports_executions where schedule_id = $1 and started_at >= $2 order by started_at desc limit 1',
          [scheduleId, new Date(since.getTime() - 1_000)],
        )
        return result.rows[0]?.status ?? null
      }), { timeout: DELIVERY_TIMEOUT, intervals: [1_000, 2_000, 3_000] })
      .toBe('completed')
  })
})
