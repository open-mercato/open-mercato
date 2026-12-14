import { test, expect, type APIRequestContext, type Locator, type Page, type Request } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-024: dashboard builder in the browser (spec `.ai/specs/2026-12-02-reports-dashboards-v2.md`).
 *
 * One dashboard, built only through the UI, is edited step by step:
 *
 *  1. Every tile kind (report, metric, gauge, text, record list) is added from the "Add tile" panel,
 *     configured in its settings dialog, saved, and rendered after a reload.
 *  2. Duplicate and remove a tile; the settings dialog: Cancel keeps the tile, Cmd/Ctrl+Enter applies.
 *  3. Move and resize with the keyboard and the mouse; a moved tile pushes colliding tiles down;
 *     the layout survives save + reload.
 *  4. Breakpoints: the tablet layout is stored apart from desktop, "Reset to automatic layout" drops it,
 *     the phone layout has one column, and a tile added after the tablet edit lands at the bottom.
 *  5. Filter bar: a field filter narrows the mapped tile, an unmapped tile shows the "filter ignored"
 *     icon, a date range token is sent to the tile run.
 *  6. "As of" line, Refresh (tier `run`, `refresh: true`) and auto-refresh, which pauses on a hidden tab.
 *  7. Drill from a grouped row, a bar and a metric; a pie does not drill; record list rows link to the record.
 *  8. `POST /dashboards/:id/run` returns one entry per tile.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean }
type Rect = { x: number; y: number; w: number; h: number }
type StoredTile = Rect & { id: string; kind: string; reportId?: string; title?: string; metric?: Record<string, unknown>; gauge?: Record<string, unknown>; text?: { markdown: string }; recordList?: Record<string, unknown> }
type StoredLayout = { tiles: StoredTile[]; breakpoints?: { md?: Array<Rect & { id: string }>; sm?: Array<Rect & { id: string }> } }
type StoredDashboard = { id: string; version: number; layout: StoredLayout; filters?: { filters: Array<{ id: string; label: string; mode: string }>; mappings: Record<string, Record<string, string>> }; refreshIntervalMinutes?: number | null }

const DAY = 86_400_000

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function decodeBase64Url(value: string): unknown {
  return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
}

/** Radix selects can lose a click while the page settles: reopen until the option is picked. */
async function pickOption(page: Page, combobox: Locator, option: string | RegExp) {
  await expect(async () => {
    // Close a stale listbox only: Escape would also close an open settings dialog.
    if (await page.getByRole('listbox').isVisible()) await page.keyboard.press('Escape')
    await combobox.click()
    await page.getByRole('option', { name: option, exact: typeof option === 'string' }).first().click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000 })
}

function tileCell(page: Page, tileId: string): Locator {
  return page.locator(`[data-tile-id="${tileId}"]`)
}

/** Grid rect of a rendered tile, read from its inline `grid-column` / `grid-row` style. */
async function rectOf(page: Page, tileId: string): Promise<Rect> {
  return tileCell(page, tileId).evaluate((node) => {
    const style = (node as HTMLElement).style
    const parse = (raw: string) => {
      const match = /(\d+)\s*\/\s*span\s*(\d+)/.exec(raw)
      if (!match) throw new Error(`unexpected grid style ${raw}`)
      return { start: Number(match[1]) - 1, span: Number(match[2]) }
    }
    const col = parse(style.gridColumn)
    const row = parse(style.gridRow)
    return { x: col.start, y: row.start, w: col.span, h: row.span }
  })
}

async function gridCols(page: Page): Promise<number> {
  return tileCell(page, 'tile_1').locator('..').evaluate((node) => {
    const match = /repeat\((\d+)/.exec((node as HTMLElement).style.gridTemplateColumns)
    return match ? Number(match[1]) : 0
  })
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

function isTileRun(request: Request, tileId?: string): boolean {
  if (request.method() !== 'POST') return false
  const path = new URL(request.url()).pathname
  return /\/api\/reports\/dashboards\/[^/]+\/tiles\/[^/]+\/run$/.test(path) && (!tileId || path.includes(`/tiles/${tileId}/run`))
}

test.describe('TC-REPORTS-024: dashboard builder UI', () => {
  test.describe.configure({ timeout: 240_000, retries: 0, mode: 'serial' })
  test.use({ viewport: { width: 1600, height: 1000 } })
  const stamp = Date.now().toString(36)
  const source = `qa-ui-024-${stamp}`
  const groupedName = `TC024 grouped ${source}`
  const barName = `TC024 bar ${source}`
  const pieName = `TC024 pie ${source}`
  let token = ''
  let folderId = ''
  let dashboardId = ''
  let groupedId = ''
  let barId = ''
  let pieId = ''
  const dealIds: string[] = []
  const reportIds: string[] = []

  const readDashboard = async (request: APIRequestContext): Promise<StoredDashboard> => {
    const response = await apiRequest(request, 'GET', `/api/reports/dashboards?id=${dashboardId}&pageSize=1`, { token })
    expect(response.status()).toBe(200)
    return ((await response.json()) as { items: StoredDashboard[] }).items[0]
  }

  const createReport = async (request: APIRequestContext, name: string, definition: Record<string, unknown>) => {
    const response = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: { folderId, name, type: definition.type, datasetId: 'customers.deals', definition },
    })
    expect(response.status(), await response.text()).toBe(201)
    const id = ((await response.json()) as { id: string }).id
    reportIds.push(id)
    return id
  }

  const openDashboard = async (page: Page) => {
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible({ timeout: 30_000 })
  }

  const openEditor = async (page: Page) => {
    await openDashboard(page)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Tile kind' })).toBeVisible()
  }

  const save = async (page: Page) => {
    const saved = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === '/api/reports/dashboards', { timeout: 30_000 })
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    const response = await saved
    expect(response.status(), await response.text()).toBe(200)
    await expect(page.getByRole('button', { name: 'Save', exact: true }), 'nothing left unsaved').toBeDisabled()
  }

  const openSettings = async (page: Page) => {
    await page.getByTestId('dashboard-settings-open').click()
    const dialog = page.getByTestId('dashboard-settings-dialog')
    await expect(dialog).toBeVisible()
    return dialog
  }

  const saveSettings = async (page: Page) => {
    const saved = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === '/api/reports/dashboards', { timeout: 30_000 })
    await page.getByTestId('dashboard-settings-save').click()
    const response = await saved
    expect(response.status(), await response.text()).toBe(200)
    await expect(page.getByTestId('dashboard-settings-dialog')).toBeHidden()
  }

  const chooseKind = async (page: Page, label: string) => {
    await pickOption(page, page.getByRole('combobox', { name: 'Tile kind' }), label)
  }

  const addReportTile = async (page: Page, kindLabel: string, reportName: string) => {
    await chooseKind(page, kindLabel)
    await page.getByRole('textbox', { name: 'Search reports' }).fill(source)
    await page.getByRole('button', { name: new RegExp(escapeRegExp(reportName)) }).click()
  }

  const settingsDialog = (page: Page) => page.getByRole('dialog').filter({ hasText: 'Tile settings' })

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })
    folderId = ((await folders.json()) as { items: FolderItem[] }).items.find((f) => f.kind === 'private' && f.ownedByViewer)!.id
    for (const deal of [
      { status: 'open', valueAmount: 100, expectedCloseAt: new Date(Date.now() - 200 * DAY).toISOString() },
      { status: 'open', valueAmount: 150, expectedCloseAt: new Date(Date.now() - 180 * DAY).toISOString() },
      { status: 'lost', valueAmount: 300, expectedCloseAt: new Date(Date.now() - 3 * DAY).toISOString() },
      { status: 'in_progress', valueAmount: 50, expectedCloseAt: new Date(Date.now() - 120 * DAY).toISOString() },
    ]) {
      const response = await apiRequest(request, 'POST', '/api/customers/deals', {
        token,
        data: { title: `TC024 ${deal.status} ${stamp}`, source, valueCurrency: 'USD', ...deal },
      })
      expect(response.ok(), await response.text()).toBe(true)
      dealIds.push(((await response.json()) as { id: string }).id)
    }
    const sourceFilter = { kind: 'literal', field: 'source', op: 'eq', value: source }
    groupedId = await createReport(request, groupedName, {
      type: 'grouped',
      fields: ['status'],
      groupBy: ['status'],
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }, { field: 'value_amount', aggregation: 'sum', alias: 'v' }],
      filters: [sourceFilter],
      sort: [],
    })
    barId = await createReport(request, barName, {
      type: 'chart',
      chart: { type: 'bar', xField: 'status', yFields: ['n'] },
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [sourceFilter],
    })
    pieId = await createReport(request, pieName, {
      type: 'chart',
      chart: { type: 'pie', xField: 'status', yFields: ['n'] },
      measures: [{ field: 'id', aggregation: 'count', alias: 'n' }],
      filters: [sourceFilter],
    })
    const response = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: { folderId, name: `TC024 dashboard ${source}`, layout: { tiles: [] } },
    })
    expect(response.status(), await response.text()).toBe(201)
    dashboardId = ((await response.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    if (dashboardId) await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    for (const id of reportIds) await deleteEntityByBody(request, token, '/api/reports/reports', id)
    for (const id of dealIds) await deleteEntityByBody(request, token, '/api/customers/deals', id)
  })

  test('every tile kind is added from the builder, configured, saved and rendered after reload', async ({ page, request }) => {
    await login(page, 'admin')
    await openEditor(page)
    await expect(page.getByText('Add reports from the library to place tiles.')).toBeVisible()

    // tile_1..3: report tiles (grouped table, bar chart, pie chart).
    await addReportTile(page, 'Report', groupedName)
    await addReportTile(page, 'Report', barName)
    await addReportTile(page, 'Report', pieName)
    await expect(page.locator('[data-tile-id]')).toHaveCount(3)

    // tile_4: metric. Picking the report opens its settings dialog.
    await addReportTile(page, 'Metric', groupedName)
    let dialog = settingsDialog(page)
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Apply' }), 'a metric needs a measure').toBeDisabled()
    await pickOption(page, dialog.getByRole('combobox').first(), 'n')
    await dialog.locator('#tile-metric-label').fill('Deals counted')
    await dialog.locator('#tile-metric-target').fill('10')
    await dialog.getByRole('button', { name: 'Apply' }).click()
    await expect(dialog).toBeHidden()

    // tile_5: gauge.
    await addReportTile(page, 'Gauge', groupedName)
    dialog = settingsDialog(page)
    await expect(dialog).toBeVisible()
    await pickOption(page, dialog.getByRole('combobox').first(), 'v')
    await dialog.locator('#tile-gauge-max').fill('1000')
    await dialog.getByRole('button', { name: 'Apply' }).click()
    await expect(dialog).toBeHidden()

    // tile_6: text.
    await chooseKind(page, 'Text')
    await page.getByRole('button', { name: 'Add Text tile' }).click()
    dialog = settingsDialog(page)
    await expect(dialog).toBeVisible()
    await dialog.locator('#tile-text').fill('# QA heading 024\n\n- point **bold**')
    await dialog.getByRole('button', { name: 'Apply' }).click()
    await expect(dialog).toBeHidden()

    // tile_7: record list.
    await chooseKind(page, 'Record list')
    await page.getByRole('button', { name: 'Add Record list tile' }).click()
    dialog = settingsDialog(page)
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Apply' }), 'a record list needs a dataset and columns').toBeDisabled()
    await pickOption(page, dialog.getByRole('combobox').first(), 'Deals')
    await dialog.getByRole('checkbox', { name: 'Title', exact: true }).click()
    await dialog.getByRole('checkbox', { name: 'Status', exact: true }).click()
    await dialog.locator('#tile-record-limit').fill('5')
    await dialog.getByRole('button', { name: 'Apply' }).click()
    await expect(dialog).toBeHidden()

    await expect(page.locator('[data-tile-id]')).toHaveCount(7)
    // New tiles never overlap: each lands in the first free slot.
    const rects = await Promise.all(Array.from({ length: 7 }, (_, i) => rectOf(page, `tile_${i + 1}`)))
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) expect(overlaps(rects[i], rects[j]), `tile_${i + 1} vs tile_${j + 1}`).toBe(false)
    }
    await save(page)

    const stored = await readDashboard(request)
    expect(stored.layout.tiles.map((tile) => tile.kind)).toEqual(['report', 'report', 'report', 'metric', 'gauge', 'text', 'record_list'])
    expect(stored.layout.tiles[0].reportId).toBe(groupedId)
    expect(stored.layout.tiles[1].reportId).toBe(barId)
    expect(stored.layout.tiles[2].reportId).toBe(pieId)
    expect(stored.layout.tiles[3]).toMatchObject({ reportId: groupedId, metric: { measure: 'n', label: 'Deals counted', target: { source: 'number', value: 10 } } })
    expect(stored.layout.tiles[4]).toMatchObject({ reportId: groupedId, gauge: { measure: 'v', min: 0, max: 1000 } })
    expect(stored.layout.tiles[5].text?.markdown).toContain('# QA heading 024')
    expect(stored.layout.tiles[6].recordList).toMatchObject({ datasetId: 'customers.deals', columns: ['title', 'status'], limit: 5 })

    // Reload in view mode: every kind renders its body.
    await openDashboard(page)
    await expect(tileCell(page, 'tile_1').locator('table')).toContainText(/open/i, { timeout: 30_000 })
    await expect(tileCell(page, 'tile_2').getByTestId('report-chart')).toBeVisible()
    await expect(tileCell(page, 'tile_3').locator('svg').first()).toBeVisible()
    await expect(tileCell(page, 'tile_4').getByTestId('dashboard-metric-value')).toHaveText('4')
    await expect(tileCell(page, 'tile_4')).toContainText('Deals counted')
    await expect(tileCell(page, 'tile_4')).toContainText('Target 10')
    await expect(tileCell(page, 'tile_5').getByRole('img')).toBeVisible()
    await expect(tileCell(page, 'tile_6').getByRole('heading', { name: 'QA heading 024' })).toBeVisible()
    await expect(tileCell(page, 'tile_6').locator('strong')).toHaveText('bold')
    await expect(tileCell(page, 'tile_7').locator('tbody tr, li').first()).toBeVisible()
  })

  test('duplicate and remove a tile; settings dialog Cancel keeps it, Cmd/Ctrl+Enter applies', async ({ page, request }) => {
    await login(page, 'admin')
    await openEditor(page)
    await tileCell(page, 'tile_6').getByRole('button', { name: 'Duplicate tile' }).click()
    await expect(page.locator('[data-tile-id]')).toHaveCount(8)
    await expect(tileCell(page, 'tile_8')).toBeVisible()
    const copy = await rectOf(page, 'tile_8')
    for (let i = 1; i <= 7; i += 1) expect(overlaps(copy, await rectOf(page, `tile_${i}`)), `copy vs tile_${i}`).toBe(false)

    // Cancel: the copy keeps the original text.
    await tileCell(page, 'tile_8').getByRole('button', { name: 'Tile settings' }).click()
    let dialog = settingsDialog(page)
    await dialog.locator('#tile-text').fill('cancelled text')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()

    // Cmd/Ctrl+Enter applies.
    await tileCell(page, 'tile_8').getByRole('button', { name: 'Tile settings' }).click()
    dialog = settingsDialog(page)
    await dialog.locator('#tile-text').fill('applied with the keyboard')
    await dialog.locator('#tile-text').press('ControlOrMeta+Enter')
    await expect(dialog).toBeHidden()
    await save(page)
    let stored = await readDashboard(request)
    expect(stored.layout.tiles).toHaveLength(8)
    expect(stored.layout.tiles[7]).toMatchObject({ id: 'tile_8', kind: 'text', text: { markdown: 'applied with the keyboard' } })
    expect(stored.layout.tiles[5].text?.markdown, 'the original tile is unchanged').toContain('# QA heading 024')

    // Escape closes the dialog without applying.
    await tileCell(page, 'tile_8').getByRole('button', { name: 'Tile settings' }).click()
    dialog = settingsDialog(page)
    await dialog.locator('#tile-text').fill('escaped')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    await tileCell(page, 'tile_8').getByRole('button', { name: 'Remove tile' }).click()
    await expect(page.locator('[data-tile-id]')).toHaveCount(7)
    await save(page)
    stored = await readDashboard(request)
    expect(stored.layout.tiles.map((tile) => tile.id)).toEqual(['tile_1', 'tile_2', 'tile_3', 'tile_4', 'tile_5', 'tile_6', 'tile_7'])
  })

  test('move and resize with the keyboard and the mouse; collisions push tiles down; layout survives reload', async ({ page, request }) => {
    await login(page, 'admin')
    await openEditor(page)
    expect(await gridCols(page)).toBe(12)

    const before1 = await rectOf(page, 'tile_1')
    const before2 = await rectOf(page, 'tile_2')
    const handle1 = tileCell(page, 'tile_1').getByRole('button', { name: 'Drag to move' })
    await handle1.focus()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => rectOf(page, 'tile_1')).toMatchObject({ x: before1.x + 1, w: before1.w })
    // tile_1 now overlaps tile_2's first column: tile_2 is pushed below it.
    const after2 = await rectOf(page, 'tile_2')
    expect(after2.y, 'the colliding tile moves down').toBeGreaterThanOrEqual(before1.y + before1.h)
    expect(after2.x).toBe(before2.x)
    await handle1.focus()
    await page.keyboard.press('Shift+ArrowDown')
    await expect.poll(() => rectOf(page, 'tile_1')).toMatchObject({ h: before1.h + 1 })
    await handle1.focus()
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => rectOf(page, 'tile_1')).toMatchObject({ x: before1.x })
    // Nothing overlaps after the keyboard moves.
    const all = await Promise.all(Array.from({ length: 7 }, (_, i) => rectOf(page, `tile_${i + 1}`)))
    for (let i = 0; i < all.length; i += 1) for (let j = i + 1; j < all.length; j += 1) expect(overlaps(all[i], all[j])).toBe(false)

    // Mouse: move tile_3 one column left, then resize it one column wider and one row taller.
    const grid = tileCell(page, 'tile_1').locator('..')
    const box = (await grid.boundingBox())!
    const gap = 8
    const colStep = (box.width - gap * 11) / 12 + gap
    const rowStep = 80 + gap
    const before3 = await rectOf(page, 'tile_3')
    const drag = async (locator: Locator, dx: number, dy: number) => {
      await locator.scrollIntoViewIfNeeded()
      const handle = (await locator.boundingBox())!
      const x = handle.x + handle.width / 2
      const y = handle.y + handle.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 6, y + 6, { steps: 3 })
      await page.mouse.move(x + dx, y + dy, { steps: 12 })
      await page.mouse.up()
      // dnd-kit swallows clicks for 50 ms after a drop (so the drop is not a click): let it pass.
      await page.waitForTimeout(200)
    }
    await drag(tileCell(page, 'tile_3').getByRole('button', { name: 'Drag to move' }), -colStep, 0)
    await expect.poll(() => rectOf(page, 'tile_3')).toMatchObject({ x: before3.x - 1, y: before3.y, w: before3.w, h: before3.h })
    await drag(tileCell(page, 'tile_3').getByRole('button', { name: 'Drag to resize' }), colStep, rowStep)
    await expect.poll(() => rectOf(page, 'tile_3')).toMatchObject({ x: before3.x - 1, w: before3.w + 1, h: before3.h + 1 })

    const domRects = Object.fromEntries(await Promise.all(Array.from({ length: 7 }, async (_, i) => [`tile_${i + 1}`, await rectOf(page, `tile_${i + 1}`)] as const)))
    await save(page)
    const stored = await readDashboard(request)
    for (const tile of stored.layout.tiles) {
      expect({ x: tile.x, y: tile.y, w: tile.w, h: tile.h }, `${tile.id} stored as shown`).toEqual(domRects[tile.id])
    }
    await openDashboard(page)
    for (const [id, rect] of Object.entries(domRects)) expect(await rectOf(page, id), `${id} after reload`).toEqual(rect)
  })

  test('breakpoints: tablet layout stored apart, reset, phone has one column, a later tile lands at the bottom', async ({ page, request }) => {
    await login(page, 'admin')
    const lgBefore = (await readDashboard(request)).layout.tiles.map(({ id, x, y, w, h }) => ({ id, x, y, w, h }))
    await openEditor(page)
    await page.getByRole('radio', { name: 'Tablet' }).click()
    await expect.poll(() => gridCols(page)).toBe(6)
    const reset = page.getByRole('button', { name: 'Reset to automatic layout' })
    await expect(reset, 'nothing to reset before an edit').toBeDisabled()
    const auto1 = await rectOf(page, 'tile_1')
    const handle1 = tileCell(page, 'tile_1').getByRole('button', { name: 'Drag to move' })
    await handle1.focus()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => rectOf(page, 'tile_1')).toMatchObject({ x: auto1.x + 1 })
    await expect(reset).toBeEnabled()
    await save(page)

    let stored = await readDashboard(request)
    expect(stored.layout.breakpoints?.md?.find((rect) => rect.id === 'tile_1')).toMatchObject({ x: auto1.x + 1 })
    expect(stored.layout.tiles.map(({ id, x, y, w, h }) => ({ id, x, y, w, h })), 'desktop layout untouched').toEqual(lgBefore)
    expect(stored.layout.breakpoints?.sm ?? [], 'phone layout not stored').toHaveLength(0)

    // Phone: one column.
    await page.getByRole('radio', { name: 'Phone' }).click()
    await expect.poll(() => gridCols(page)).toBe(1)
    for (let i = 1; i <= 7; i += 1) expect((await rectOf(page, `tile_${i}`)).w).toBe(1)

    // Reload keeps the tablet edit.
    await openEditor(page)
    await page.getByRole('radio', { name: 'Tablet' }).click()
    await expect.poll(() => rectOf(page, 'tile_1')).toMatchObject({ x: auto1.x + 1 })

    // Reset drops the stored tablet layout.
    await page.getByRole('button', { name: 'Reset to automatic layout' }).click()
    await expect.poll(() => rectOf(page, 'tile_1')).toMatchObject({ x: auto1.x })
    await save(page)
    stored = await readDashboard(request)
    expect(stored.layout.breakpoints?.md ?? [], 'tablet layout dropped').toHaveLength(0)

    // Edit tablet again, then add a tile on desktop: on tablet it lands below every edited tile.
    await handle1.focus()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => rectOf(page, 'tile_1')).toMatchObject({ x: auto1.x + 1 })
    await page.getByRole('radio', { name: 'Desktop' }).click()
    await expect.poll(() => gridCols(page)).toBe(12)
    await chooseKind(page, 'Text')
    await page.getByRole('button', { name: 'Add Text tile' }).click()
    const dialog = settingsDialog(page)
    await dialog.locator('#tile-text').fill('late tile')
    await dialog.getByRole('button', { name: 'Apply' }).click()
    await expect(tileCell(page, 'tile_8')).toBeVisible()
    await page.getByRole('radio', { name: 'Tablet' }).click()
    await expect.poll(() => gridCols(page)).toBe(6)
    const others = await Promise.all(Array.from({ length: 7 }, (_, i) => rectOf(page, `tile_${i + 1}`)))
    const bottom = Math.max(...others.map((rect) => rect.y + rect.h))
    expect((await rectOf(page, 'tile_8')).y, 'the new tile is appended below the edited tablet layout').toBeGreaterThanOrEqual(bottom)
    await save(page)
    stored = await readDashboard(request)
    expect(stored.layout.tiles.some((tile) => tile.id === 'tile_8')).toBe(true)
    expect(stored.layout.breakpoints?.md?.some((rect) => rect.id === 'tile_8') ?? false, 'the tablet layout lists only edited tiles').toBe(false)

    // Clean up: drop the extra tile and the tablet layout so later steps see 7 tiles.
    await page.getByRole('button', { name: 'Reset to automatic layout' }).click()
    await tileCell(page, 'tile_8').getByRole('button', { name: 'Remove tile' }).click()
    await save(page)
    stored = await readDashboard(request)
    expect(stored.layout.tiles).toHaveLength(7)
  })

  test('filter bar: a field filter narrows the mapped tile, unmapped tiles show the ignored icon, date tokens are sent', async ({ page, request }) => {
    await login(page, 'admin')
    await openDashboard(page)
    // Filters are defined in the dashboard settings dialog (round 2, #9), mapped per tile in edit mode.
    const settings = await openSettings(page)
    await settings.getByRole('button', { name: 'Add filter' }).click()
    await settings.getByRole('button', { name: 'Add filter' }).click()
    const labels = settings.getByRole('textbox', { name: 'Label', exact: true })
    await labels.nth(0).fill('Deal status')
    await labels.nth(1).fill('Close date')
    await pickOption(page, settings.getByRole('combobox', { name: 'Values from dataset' }).first(), 'Deals')
    await pickOption(page, settings.getByRole('combobox', { name: 'Field', exact: true }).first(), 'Status')
    await pickOption(page, settings.getByRole('combobox', { name: 'Selection' }).nth(1), 'Date range')
    await saveSettings(page)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await expect(page.getByRole('combobox', { name: 'Tile kind' })).toBeVisible()

    // Map both filters to the grouped report tile only.
    await tileCell(page, 'tile_1').getByRole('button', { name: 'Tile settings' }).click()
    const dialog = settingsDialog(page)
    await expect(dialog.getByText('Deal status')).toBeVisible()
    await pickOption(page, dialog.getByRole('combobox').nth(0), 'Status')
    await pickOption(page, dialog.getByRole('combobox').nth(1), 'Expected close')
    await dialog.getByRole('button', { name: 'Apply' }).click()
    await expect(dialog).toBeHidden()
    await save(page)

    const stored = await readDashboard(request)
    expect(stored.filters?.filters.map((filter) => ({ label: filter.label, mode: filter.mode }))).toEqual([
      { label: 'Deal status', mode: 'single' },
      { label: 'Close date', mode: 'date_range' },
    ])
    const [statusFilter, dateFilter] = stored.filters!.filters
    expect(stored.filters?.mappings).toEqual({ tile_1: { [statusFilter.id]: 'status', [dateFilter.id]: 'expected_close_at' } })

    await openDashboard(page)
    const bar = page.getByRole('region', { name: 'Dashboard filters' })
    await expect(bar).toBeVisible()
    await expect(tileCell(page, 'tile_1').locator('table')).toContainText(/open/i, { timeout: 30_000 })

    const statusRun = page.waitForRequest((req) => isTileRun(req, 'tile_1') && (req.postDataJSON() as { filters?: Record<string, unknown> }).filters?.[statusFilter.id] === 'lost')
    await pickOption(page, bar.getByRole('combobox', { name: 'Deal status' }), /^lost$/i)
    await statusRun
    await expect(tileCell(page, 'tile_1').locator('table')).not.toContainText(/open/i)
    await expect(tileCell(page, 'tile_1').locator('table')).toContainText(/lost/i)
    // The metric tile is not mapped: it says so instead of filtering.
    await expect(tileCell(page, 'tile_4').getByLabel('Some dashboard filters do not apply to this tile')).toBeVisible()
    await expect(tileCell(page, 'tile_4').getByTestId('dashboard-metric-value')).toHaveText('4')
    await expect(tileCell(page, 'tile_1').getByLabel('Some dashboard filters do not apply to this tile')).toHaveCount(0)

    // Back to all statuses, then a date token: only the deal closing in the last 30 days stays.
    await pickOption(page, bar.getByRole('combobox', { name: 'Deal status' }), 'All')
    const dateRun = page.waitForRequest((req) => isTileRun(req, 'tile_1') && (req.postDataJSON() as { filters?: Record<string, unknown> }).filters?.[dateFilter.id] === 'last_30_days')
    await pickOption(page, bar.getByRole('combobox', { name: 'Close date' }), 'Last 30 days')
    await dateRun
    await expect(tileCell(page, 'tile_1').locator('table')).not.toContainText(/open/i)
    await expect(tileCell(page, 'tile_1').locator('table')).toContainText(/lost/i)
  })

  test('"As of" line, Refresh and auto-refresh, which pauses on a hidden tab', async ({ page, request }) => {
    await login(page, 'admin')
    await openDashboard(page)
    const settings = await openSettings(page)
    await pickOption(page, settings.getByRole('combobox', { name: 'Auto-refresh' }), 'Every 5 min')
    await saveSettings(page)
    expect((await readDashboard(request)).refreshIntervalMinutes).toBe(5)

    await page.clock.install()
    await openDashboard(page)
    const asOf = page.getByTestId('dashboard-as-of')
    await expect(asOf).toContainText('As of', { timeout: 30_000 })
    await expect(asOf).toContainText('Refreshes every 5 min')

    const refreshed = page.waitForRequest((req) => isTileRun(req, 'tile_1') && (req.postDataJSON() as { tier?: string; refresh?: boolean }).tier === 'run' && (req.postDataJSON() as { refresh?: boolean }).refresh === true)
    await page.getByRole('button', { name: 'Refresh' }).click()
    await refreshed
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled({ timeout: 30_000 })

    // Auto-refresh after 5 minutes on a visible tab.
    const auto = page.waitForRequest((req) => isTileRun(req, 'tile_1') && (req.postDataJSON() as { refresh?: boolean }).refresh === true, { timeout: 15_000 })
    await page.clock.fastForward('05:01')
    await auto
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled({ timeout: 30_000 })

    // Hidden tab: the interval fires but no tile reruns.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    let hiddenRuns = 0
    const onRequest = (req: Request) => { if (isTileRun(req)) hiddenRuns += 1 }
    page.on('request', onRequest)
    await page.clock.fastForward('05:01')
    await page.waitForTimeout(1_500)
    page.off('request', onRequest)
    expect(hiddenRuns, 'no auto-refresh while the tab is hidden').toBe(0)

    // Visible again: the next interval refreshes.
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const again = page.waitForRequest((req) => isTileRun(req, 'tile_1'), { timeout: 15_000 })
    await page.clock.fastForward('05:01')
    await again
  })

  test('drill from a grouped row, a bar and a metric; a pie does not drill; record list rows link to the record', async ({ page }) => {
    await login(page, 'admin')

    // Grouped row.
    await openDashboard(page)
    const row = tileCell(page, 'tile_1').locator('tbody tr').filter({ hasText: /lost/i })
    await expect(row).toBeVisible({ timeout: 30_000 })
    await row.click()
    await page.waitForURL(new RegExp(`/backend/reports/${groupedId}\\?`))
    let drill = new URL(page.url()).searchParams.get('drill')
    expect(decodeBase64Url(drill!)).toEqual([{ field: 'status', op: 'eq', value: 'lost' }])

    // Bar: hover the bar, then click it.
    await openDashboard(page)
    const bars = tileCell(page, 'tile_2').locator('.recharts-bar-rectangle')
    await expect(bars.first()).toBeVisible({ timeout: 30_000 })
    await expect(async () => {
      const box = (await bars.first().boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      await page.waitForURL(new RegExp(`/backend/reports/${barId}\\?`), { timeout: 2_000 })
    }).toPass({ timeout: 20_000 })
    drill = new URL(page.url()).searchParams.get('drill')
    const barDrill = decodeBase64Url(drill!) as Array<{ field: string; op: string; value: string }>
    expect(barDrill).toHaveLength(1)
    expect(barDrill[0]).toMatchObject({ field: 'status', op: 'eq' })
    expect(['open', 'lost', 'in_progress']).toContain(barDrill[0].value)

    // Pie: clicking a slice stays on the dashboard.
    await openDashboard(page)
    const slice = tileCell(page, 'tile_3').locator('.recharts-sector, .recharts-pie-sector path').first()
    await expect(slice).toBeVisible({ timeout: 30_000 })
    await slice.click({ force: true })
    await page.waitForTimeout(1_500)
    expect(new URL(page.url()).pathname).toBe(`/backend/reports/dashboards/${dashboardId}`)

    // Metric: the value opens the report, undrilled.
    const metricButton = tileCell(page, 'tile_4').getByRole('button').filter({ has: page.getByTestId('dashboard-metric-value') })
    await expect(metricButton).toBeVisible()
    await metricButton.click()
    await page.waitForURL(new RegExp(`/backend/reports/${groupedId}`))
    expect(new URL(page.url()).searchParams.get('drill')).toBeNull()

    // Record list: the first column links to the record page.
    await openDashboard(page)
    const link = tileCell(page, 'tile_7').locator('a[href^="/backend/customers/deals/"]').first()
    await expect(link).toBeVisible({ timeout: 30_000 })
    const href = await link.getAttribute('href')
    expect(href).toMatch(/^\/backend\/customers\/deals\/[0-9a-f-]{36}$/)
    await link.click()
    await page.waitForURL(new RegExp(escapeRegExp(href!)))
  })

  test('POST /dashboards/:id/run returns one entry per tile', async ({ request }) => {
    const response = await apiRequest(request, 'POST', `/api/reports/dashboards/${dashboardId}/run`, { token, data: {} })
    expect(response.status(), await response.text()).toBe(200)
    const body = (await response.json()) as { mode: string; runAs: { kind: string }; tiles: Array<{ tileId: string; kind?: string; status: string; metric?: { value: number } }> }
    expect(body.mode).toBe('sync')
    expect(body.runAs.kind).toBe('viewer')
    expect(body.tiles.map((tile) => tile.tileId)).toEqual(['tile_1', 'tile_2', 'tile_3', 'tile_4', 'tile_5', 'tile_6', 'tile_7'])
    for (const tile of body.tiles) expect(tile.status, `${tile.tileId} status`).toBe('ok')
    expect(body.tiles[3].metric?.value).toBe(4)
  })
})
