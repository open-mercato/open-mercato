import { test, expect, type APIRequestContext } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-025: report and dashboard PDF (`.ai/specs/2026-12-02-reports-exports-and-pdf.md`,
 * "PDF" section and As-built notes 2, 3, 10).
 *
 * Runs with the Chromium renderer (a Chrome install or `OM_PDF_CHROMIUM_PATH`). The text of each
 * file is read back with pdfjs.
 *
 *  1. Chart report: async export (202) completes, `application/pdf` with a `.pdf` name; the header
 *     names the report, "As of", "Run by", "Folder" and the filters; the chart is drawn (category
 *     labels from the SVG plus the table below); no "charts unavailable" notice; portrait A4.
 *  2. Flat list over 2 000 rows: the table stops at 2 000 rows with the footer
 *     "Showing 2 000 of 2 001 rows. Download XLSX for the full data." and pages are numbered.
 *  3. Pivot wider than 8 columns prints landscape; a narrow pivot stays portrait.
 *  4. Dashboard PDF exported by another user: the tile over a report they may not open prints
 *     "You do not have access to this tile." and never the private report's name; the other tiles render.
 *
 * Not here: the `pdf-lib` fallback without Chromium and the `pdf_timeout` / `pdf_too_large` errors need
 * a different app environment; they are unit-tested (`report-pdf.test.ts`, `report-pdf-errors.test.ts`).
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }
type Execution = { id: string; status: string; error?: string | null }

const TERMINAL = new Set(['completed', 'failed', 'cancelled', 'skipped'])
const DEAL_COUNT = 2001
const STATUSES = ['open', 'won', 'lost'] as const

async function waitForExecution(request: APIRequestContext, token: string, id: string, timeoutMs = 120_000): Promise<Execution> {
  let last: Execution | null = null
  await expect
    .poll(
      async () => {
        const response = await apiRequest(request, 'GET', `/api/reports/executions/${id}`, { token })
        last = (await response.json()) as Execution
        return TERMINAL.has(last.status)
      },
      { timeout: timeoutMs, intervals: [500, 1000] },
    )
    .toBe(true)
  return last!
}

type ReadPdf = { text: string; pages: number; width: number; height: number; headers: Record<string, string> }

async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as {
    getDocument: (input: { data: Uint8Array; useSystemFonts?: boolean }) => {
      promise: Promise<{ numPages: number; getPage: (n: number) => Promise<{ getTextContent: () => Promise<{ items: Array<{ str?: string }> }> }> }>
    }
  }
  const doc = await pdfjs.getDocument({ data: bytes, useSystemFonts: true }).promise
  const pages: string[] = []
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent()
    pages.push(content.items.map((item) => item.str ?? '').join(' '))
  }
  // Normalise the narrow no-break spaces used as thousands separators, and the separate text runs
  // recent Chromium builds emit for parentheses ("( UTC )" → "(UTC)").
  return pages
    .join('\n')
    .replace(/[  ]/g, ' ').replace(/[ \t]+/g, ' ')
    .replace(/\( +/g, '(')
    .replace(/ +\)/g, ')')
}

async function exportPdf(request: APIRequestContext, token: string, path: string): Promise<ReadPdf> {
  const started = await apiRequest(request, 'POST', path, { token, data: { format: 'pdf', timeZone: 'UTC' } })
  expect(started.status(), await started.text()).toBe(202)
  const { executionId, mode } = (await started.json()) as { executionId: string; mode: string }
  expect(mode).toBe('async')
  const done = await waitForExecution(request, token, executionId)
  expect(done.status, `PDF export (error: ${done.error ?? 'none'})`).toBe('completed')
  const download = await apiRequest(request, 'GET', `/api/reports/executions/${executionId}/download`, { token })
  expect(download.status()).toBe(200)
  const body = await download.body()
  expect(body.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  const pdf = await PDFDocument.load(body)
  const { width, height } = pdf.getPage(0).getSize()
  return { text: await pdfText(new Uint8Array(body)), pages: pdf.getPageCount(), width, height, headers: download.headers() }
}

function occurrences(text: string, word: string): number {
  // Case-insensitive: statuses print their dictionary label ("Open").
  return text.split(new RegExp(`\\b${word}\\b`, 'i')).length - 1
}

test.describe('TC-REPORTS-025: report and dashboard PDF', () => {
  test.describe.configure({ timeout: 300_000, retries: 0, mode: 'serial' })
  const source = `qa-025-${Date.now().toString(36)}`
  let token = ''
  let employeeToken = ''
  let privateFolderId = ''
  let publicFolderId = ''
  const dealIds: string[] = []
  const reportIds: string[] = []
  let dashboardId: string | null = null
  const sourceFilter = () => [{ kind: 'literal', field: 'source', op: 'eq', value: source }]

  const createReport = async (request: APIRequestContext, name: string, definition: Record<string, unknown>, folderId = privateFolderId) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name: `TC025 ${name} ${source}`, type: definition.type, datasetId: 'customers.deals', definition },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }

  test.beforeAll(async ({ request }) => {
    test.setTimeout(300_000)
    token = await getAuthToken(request)
    employeeToken = await getAuthToken(request, 'employee')
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    privateFolderId = folders.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    publicFolderId = folders.find((f) => f.kind === 'public' && !f.parentFolderId)!.id
    expect(privateFolderId && publicFolderId).toBeTruthy()

    // 2 001 deals over the 12 months of 2026, statuses rotating.
    let next = 0
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        while (next < DEAL_COUNT) {
          const i = next++
          const month = String((i % 12) + 1).padStart(2, '0')
          const response = await apiRequest(request, 'POST', '/api/customers/deals', {
            token,
            data: {
              title: `TC025 deal ${String(i).padStart(4, '0')}`,
              source,
              status: STATUSES[i % STATUSES.length],
              valueAmount: i,
              valueCurrency: 'USD',
              expectedCloseAt: `2026-${month}-15T12:00:00Z`,
            },
          })
          expect(response.status(), await response.text()).toBe(201)
          dealIds.push(((await response.json()) as { id: string }).id)
        }
      }),
    )
  })

  test.afterAll(async ({ request }) => {
    test.setTimeout(300_000)
    await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    for (const id of reportIds.reverse()) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    let next = 0
    await Promise.all(
      Array.from({ length: 20 }, async () => {
        while (next < dealIds.length) await deleteEntityByBody(request, token, '/api/customers/deals', dealIds[next++])
      }),
    )
  })

  test('a chart report prints its header, filters, the chart and the table in portrait', async ({ request }) => {
    const id = await createReport(request, 'chart', {
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['n'] },
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: sourceFilter(),
    })
    const pdf = await exportPdf(request, token, `/api/reports/reports/${id}/export`)
    expect(pdf.headers['content-type']).toBe('application/pdf')
    expect(pdf.headers['content-disposition']).toMatch(/filename="TC025_chart_.*\.pdf"/)
    expect(pdf.width, 'portrait').toBeLessThan(pdf.height)
    expect(Math.round(pdf.width)).toBe(595)
    expect(pdf.text).toContain(`TC025 chart ${source}`.replace(/-/g, '-'))
    expect(pdf.text).toMatch(/As of: \w{3} \d{1,2}, \d{4}.*\(UTC\)/)
    expect(pdf.text).toContain('Run by: admin@acme.com')
    expect(pdf.text).toContain('Folder: My Reports')
    expect(pdf.text).toMatch(new RegExp(`Filters: Source: ${source}`))
    expect(pdf.text).not.toContain('Charts unavailable')
    // Each status appears as a chart axis label (SVG text) and as a table row.
    for (const status of STATUSES) expect(occurrences(pdf.text, status), `"${status}" in chart and table`).toBeGreaterThanOrEqual(2)
    expect(pdf.text).toContain('667')
    expect(pdf.text).toMatch(/Page 1 of 1/)
  })

  test('a flat list over 2 000 rows is capped with the XLSX footer', async ({ request }) => {
    const id = await createReport(request, 'flat', {
      type: 'flat_list',
      fields: ['title', 'status', 'value_amount'],
      filters: sourceFilter(),
      sort: [{ field: 'value_amount', dir: 'asc' }],
    })
    const pdf = await exportPdf(request, token, `/api/reports/reports/${id}/export`)
    expect(pdf.text).toMatch(/Showing 2 000 of 2 001 rows\. Download XLSX for the full data\./)
    expect(pdf.text).toContain('TC025 deal 1999')
    expect(pdf.text, 'row 2 001 is past the cap').not.toContain('TC025 deal 2000')
    expect(pdf.pages).toBeGreaterThan(10)
    expect(pdf.text).toMatch(new RegExp(`Page ${pdf.pages} of ${pdf.pages}`))
    // The table header repeats on every page.
    expect(occurrences(pdf.text, 'Title')).toBeGreaterThanOrEqual(pdf.pages)
  })

  test('a pivot wider than 8 columns prints landscape, a narrow one portrait', async ({ request }) => {
    const wide = await createReport(request, 'pivot month', {
      type: 'pivot',
      rows: ['status'],
      cols: ['expected_close_at'],
      granularity: { expected_close_at: 'month' },
      value: { field: 'id', aggregation: 'count', alias: 'n' },
      filters: sourceFilter(),
    })
    const narrow = await createReport(request, 'pivot quarter', {
      type: 'pivot',
      rows: ['status'],
      cols: ['expected_close_at'],
      granularity: { expected_close_at: 'quarter' },
      value: { field: 'id', aggregation: 'count', alias: 'n' },
      filters: sourceFilter(),
    })
    const widePdf = await exportPdf(request, token, `/api/reports/reports/${wide}/export`)
    expect(widePdf.width, '13+ columns: landscape').toBeGreaterThan(widePdf.height)
    for (const status of STATUSES) expect(widePdf.text.toLowerCase()).toContain(status)
    const narrowPdf = await exportPdf(request, token, `/api/reports/reports/${narrow}/export`)
    expect(narrowPdf.width, 'about 6 columns: portrait').toBeLessThan(narrowPdf.height)
  })

  test('a dashboard PDF marks the tile the viewer may not open and renders the others', async ({ request }) => {
    const publicReport = await createReport(
      request,
      'public grouped',
      {
        type: 'grouped',
        fields: ['status'],
        groupBy: ['status'],
        measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
        filters: sourceFilter(),
        sort: [],
      },
      publicFolderId,
    )
    const privateName = `TC025 secret ${source}`
    const privateResponse = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId: privateFolderId,
        name: privateName,
        type: 'summary',
        datasetId: 'customers.deals',
        definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: sourceFilter() },
      },
    })
    expect(privateResponse.status()).toBe(201)
    const privateReport = ((await privateResponse.json()) as { id: string }).id
    reportIds.push(privateReport)

    const dashboardName = `TC025 dashboard ${source}`
    const created = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId: publicFolderId,
        name: dashboardName,
        layout: {
          tiles: [
            { id: 'pub', kind: 'report', reportId: publicReport, x: 0, y: 0, w: 6, h: 4 },
            { id: 'priv', kind: 'report', reportId: privateReport, x: 6, y: 0, w: 6, h: 4 },
            { id: 'note', kind: 'text', title: 'TC025 note', text: { markdown: '**Quarterly** numbers' }, x: 0, y: 4, w: 12, h: 2 },
          ],
        },
      },
    })
    expect(created.status(), await created.text()).toBe(201)
    dashboardId = ((await created.json()) as { id: string }).id

    // The admin sees every tile.
    const adminPdf = await exportPdf(request, token, `/api/reports/dashboards/${dashboardId}/export`)
    expect(adminPdf.text).toContain(dashboardName)
    expect(adminPdf.text).toContain(privateName)
    expect(adminPdf.text).not.toContain('You do not have access to this tile.')

    // The employee may open the public dashboard but not the admin's private report.
    const pdf = await exportPdf(request, employeeToken, `/api/reports/dashboards/${dashboardId}/export`)
    expect(pdf.text).toContain(dashboardName)
    expect(pdf.text).toContain('Run by: employee@acme.com')
    expect(pdf.text).toContain(`TC025 public grouped ${source}`)
    for (const status of STATUSES) expect(pdf.text.toLowerCase()).toContain(status)
    expect(pdf.text).toContain('You do not have access to this tile.')
    expect(pdf.text, 'the forbidden tile never names the private report').not.toContain(privateName)
    expect(pdf.text).toContain('TC025 note')
    expect(pdf.text).toContain('Quarterly numbers')
    expect(pdf.text).not.toContain('**Quarterly**')
  })
})
