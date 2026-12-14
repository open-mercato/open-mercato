import { test, expect, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/modules/core/__integration__/helpers/auth'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { deleteEntityByBody } from '@open-mercato/core/modules/core/__integration__/helpers/crmFixtures'

/**
 * TC-REPORTS-056: gauge band editor (spec `2026-12-12-reports-review-feedback-round-3.md` #6).
 *
 *  1. "Add band" with no bands creates two bands split at the middle of min–max.
 *  2. Bands read in ascending order as ranges: after an end is typed out of order and the input
 *     loses focus, the rows re-sort and each "From" is the previous row's end.
 *  3. An end at or above the gauge maximum shows an error and disables Apply.
 *  4. The "Higher is better" preset replaces the bands with three after a confirmation.
 *  5. Apply + Save persists the bands; reopening the dialog shows them.
 *
 * Self-contained: one summary report and one dashboard with a gauge tile, deleted in teardown.
 */

type FolderItem = { id: string; kind: string; ownedByViewer?: boolean; parentFolderId?: string | null }

test.describe('TC-REPORTS-056: gauge band editor', () => {
  test.describe.configure({ timeout: 180_000, retries: 0, mode: 'serial' })
  const stamp = Date.now().toString(36)
  let token = ''
  let reportId = ''
  let dashboardId = ''
  const errors: string[] = []

  test.beforeAll(async ({ request }) => {
    token = await getAuthToken(request)
    const folders = ((await (await apiRequest(request, 'GET', '/api/reports/folders?pageSize=100', { token })).json()) as { items: FolderItem[] }).items
    const folderId = folders.find((folder) => folder.kind === 'private' && folder.ownedByViewer && !folder.parentFolderId)!.id
    const report = await apiRequest(request, 'POST', '/api/reports/reports', {
      token,
      data: {
        folderId,
        name: `TC056 deal count ${stamp}`,
        type: 'summary',
        datasetId: 'customers.deals',
        definition: { type: 'summary', measures: [{ field: 'id', aggregation: 'count', alias: 'n' }], filters: [] },
      },
    })
    expect(report.status(), await report.text()).toBe(201)
    reportId = ((await report.json()) as { id: string }).id
    const dashboard = await apiRequest(request, 'POST', '/api/reports/dashboards', {
      token,
      data: {
        folderId,
        name: `TC056 dashboard ${stamp}`,
        layout: {
          tiles: [{ id: 'tile_g', kind: 'gauge', reportId, x: 0, y: 0, w: 6, h: 3, mode: 'inline', gauge: { measure: 'n', min: 0, max: 100, bands: [] } }],
        },
      },
    })
    expect(dashboard.status(), await dashboard.text()).toBe(201)
    dashboardId = ((await dashboard.json()) as { id: string }).id
  })

  test.afterAll(async ({ request }) => {
    if (dashboardId) await deleteEntityByBody(request, token, '/api/reports/dashboards', dashboardId)
    await deleteEntityByBody(request, token, '/api/reports/reports', reportId || null)
  })

  test.beforeEach(({ page }) => {
    errors.length = 0
    page.on('pageerror', (error) => errors.push(error.message))
  })

  test.afterEach(() => {
    expect(errors, 'no uncaught page errors').toEqual([])
  })

  const openTileSettings = async (page: Page) => {
    await page.goto(`/backend/reports/dashboards/${dashboardId}`)
    await page.getByRole('button', { name: 'Edit', exact: true }).click()
    await page.getByTestId('dashboard-tile-tile_g').getByRole('button', { name: 'Tile settings' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('Maximum')).toHaveValue('100')
    return dialog
  }

  test('add, re-sort, validate, preset, apply and persist', async ({ page }) => {
    await login(page, 'admin')
    const dialog = await openTileSettings(page)
    const rows = dialog.getByTestId('reports-band-row')
    const starts = dialog.getByTestId('reports-band-start')
    const apply = dialog.getByRole('button', { name: 'Apply', exact: true })

    await dialog.getByRole('button', { name: 'Add band' }).click()
    await expect(rows).toHaveCount(2)
    await expect(dialog.getByLabel('End of band 1')).toHaveValue('50')
    await expect(dialog.getByTestId('reports-band-preview')).toBeVisible()

    await dialog.getByRole('button', { name: 'Add band' }).click()
    await expect(rows).toHaveCount(3)
    await expect(dialog.getByLabel('End of band 1')).toHaveValue('25')
    await expect(dialog.getByLabel('End of band 2')).toHaveValue('50')

    await dialog.getByLabel('End of band 1').fill('70')
    await dialog.getByLabel('End of band 1').blur()
    await expect(dialog.getByLabel('End of band 1')).toHaveValue('50')
    await expect(dialog.getByLabel('End of band 2')).toHaveValue('70')
    await expect(starts.nth(0)).toContainText('0')
    await expect(starts.nth(1)).toContainText('50')
    await expect(starts.nth(2)).toContainText('70')

    await dialog.getByLabel('End of band 2').fill('150')
    await dialog.getByLabel('End of band 2').blur()
    await expect(dialog.getByText('Must be below 100')).toBeVisible()
    await expect(apply).toBeDisabled()
    await dialog.getByLabel('End of band 2').fill('60')
    await dialog.getByLabel('End of band 2').blur()
    await expect(dialog.getByText('Must be below 100')).toHaveCount(0)
    await expect(apply).toBeEnabled()

    await dialog.getByRole('button', { name: 'Higher is better' }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Replace', exact: true }).click()
    await expect(rows).toHaveCount(3)
    const presetEnds = [await dialog.getByLabel('End of band 1').inputValue(), await dialog.getByLabel('End of band 2').inputValue()]
    expect(presetEnds.map(Number)[0]).toBeLessThan(presetEnds.map(Number)[1])

    await apply.click()
    await expect(dialog).toHaveCount(0)
    const saved = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname === '/api/reports/dashboards', { timeout: 30_000 })
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    expect((await saved).status()).toBe(200)

    const reopened = await openTileSettings(page)
    await expect(reopened.getByTestId('reports-band-row')).toHaveCount(3)
    await expect(reopened.getByLabel('End of band 1')).toHaveValue(presetEnds[0])
    await expect(reopened.getByLabel('End of band 2')).toHaveValue(presetEnds[1])
  })
})
