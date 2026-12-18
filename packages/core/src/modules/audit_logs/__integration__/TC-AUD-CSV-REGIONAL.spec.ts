import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { DICTIONARY_ENTRY_RESOURCE_KIND, createAuditableDictionaryEntry, exportActionLogs, EXPORT_PATH } from './helpers/auditLogsApi'

const payload = 'Łódź; "North", 東京\r\nsecond row;=1+1'
const protectedPayload = 'Łódź; "North", 東京\r\nsecond row;\'=1+1'

function parseAuditCsv(text: string, delimiter: 'comma' | 'semicolon') {
  const separator = delimiter === 'comma' ? ',' : ';'
  const records: string[][] = []
  let row: string[] = []
  let field = ''
  let quoted = false
  const body = text.replace(/^\uFEFF/, '')
  for (let index = 0; index < body.length; index++) {
    const char = body[index]
    if (char === '"') {
      if (quoted && body[index + 1] === '"') {
        field += '"'
        index++
      } else {
        quoted = !quoted
      }
    } else if (!quoted && (char === separator || char === '\n' || char === '\r')) {
      row.push(field)
      field = ''
      if (char !== separator) {
        records.push(row)
        row = []
        if (char === '\r' && body[index + 1] === '\n') index++
      }
    } else {
      field += char
    }
  }
  expect(quoted).toBe(false)
  if (row.length || field) records.push([...row, field])
  const [headers, ...rows] = records
  return { headers, rows }
}

for (const locale of ['en', 'pl'] as const) {
  test(`regional CSV API and native export menu preserve fields (${locale})`, async ({ page, request }, testInfo) => {
    const token = await getAuthToken(request, 'admin')
    const fixture = await createAuditableDictionaryEntry(request, token, { keyPrefix: `regional-${locale}`, label: 'Original' })
    try {
      const updated = await apiRequest(request, 'PATCH', `/api/dictionaries/${fixture.dictionaryId}/entries/${fixture.entryId}`, {
        token, data: { label: payload },
      })
      expect(updated.status()).toBe(200)
      const filters = { resourceKind: DICTIONARY_ENTRY_RESOURCE_KIND, resourceId: fixture.entryId, actionType: 'edit' }
      for (const delimiter of ['comma', 'semicolon'] as const) {
        const response = await exportActionLogs(request, token, { ...filters, csvDelimiter: delimiter })
        expect(response.status()).toBe(200)
        const bytes = await response.body()
        expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(delimiter === 'semicolon')
        const parsed = parseAuditCsv(bytes.toString('utf8'), delimiter)
        expect(parsed.headers).toEqual(['When', 'User', 'Action', 'Field', 'Old Value', 'New Value', 'Source'])
        const labelRow = parsed.rows.find((row) => row[3] === 'label')
        expect(labelRow?.[4]).toBe('Original')
        expect(labelRow?.[5]).toBe(protectedPayload)
        expect(parsed.rows.every((row) => row.length === 7)).toBe(true)
      }
      const defaultResponse = await exportActionLogs(request, token, filters)
      const commaResponse = await exportActionLogs(request, token, { ...filters, csvDelimiter: 'comma' })
      expect(await defaultResponse.body()).toEqual(await commaResponse.body())

      await setAuthSessionCookies(page, token, { locale })
      await page.goto('/backend/audit-logs')
      const exportButton = page.getByRole('button', { name: locale === 'pl' ? 'Eksportuj' : 'Export', exact: true })
      await expect(exportButton).toBeEnabled()
      const notice = page.getByRole('region', { name: locale === 'pl' ? 'Informacja o Enterprise i RODO' : 'Enterprise GDPR notice' })
      if (await notice.isVisible()) {
        await notice.getByRole('button', { name: locale === 'pl' ? 'Zamknij' : 'Dismiss', exact: true }).click()
        await expect(notice).toBeHidden()
      }
      await exportButton.click()
      const menu = page.getByRole('menu')
      await expect(menu.getByText(locale === 'pl' ? 'CSV (przecinek)' : 'CSV (comma)', { exact: true })).toBeVisible()
      await expect(menu.getByText(locale === 'pl' ? 'CSV (średnik — regionalny Excel)' : 'CSV (semicolon — regional Excel)', { exact: true })).toBeVisible()
      const screenshot = testInfo.outputPath(`regional-menu-${locale}.png`)
      await page.screenshot({ path: screenshot, fullPage: true })
      await testInfo.attach(`regional-menu-${locale}`, { path: screenshot, contentType: 'image/png' })
      await page.keyboard.press('Escape')
      await expect(menu).toBeHidden()
      await page.setViewportSize({ width: 390, height: 844 })
      await exportButton.focus()
      await page.keyboard.press('Enter')
      await expect(menu).toBeVisible()
      const narrowScreenshot = testInfo.outputPath(`regional-menu-${locale}-narrow.png`)
      await page.screenshot({ path: narrowScreenshot, fullPage: true })
      await testInfo.attach(`regional-menu-${locale}-narrow`, { path: narrowScreenshot, contentType: 'image/png' })
      for (const index of [0, 1]) {
        if (index > 0) await exportButton.click()
        const downloadPromise = page.waitForEvent('download')
        await page.getByRole('menu').getByRole('button', { name: 'CSV', exact: true }).nth(index).click()
        const download = await downloadPromise
        expect(download.suggestedFilename()).toBe('changelog-export.csv')
        const path = testInfo.outputPath(`regional-${locale}-${index === 0 ? 'comma' : 'semicolon'}.csv`)
        await download.saveAs(path)
        await testInfo.attach(`regional-${locale}-${index}`, { path, contentType: 'text/csv' })
        const bytes = await readFile(path)
        const parsed = parseAuditCsv(bytes.toString('utf8'), index === 0 ? 'comma' : 'semicolon')
        expect(parsed.rows.some((row) => row[5] === protectedPayload)).toBe(true)
        expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(index === 1)
      }
      await page.getByLabel(locale === 'pl' ? 'Tylko do cofnięcia' : 'Undoable only', { exact: true }).check()
      await expect(exportButton).toBeEnabled()
      await exportButton.click()
      const filteredRequest = page.context().waitForEvent('request', (request) => {
        const url = new URL(request.url())
        return url.pathname === EXPORT_PATH && url.searchParams.get('undoableOnly') === 'true'
      })
      const filteredDownload = page.waitForEvent('download')
      await page.getByRole('menu').getByRole('button', { name: 'CSV', exact: true }).nth(1).click()
      await filteredRequest
      expect((await filteredDownload).suggestedFilename()).toBe('changelog-export.csv')
    } finally {
      const deleted = await apiRequest(request, 'DELETE', `/api/dictionaries/${fixture.dictionaryId}`, { token })
      expect(deleted.ok()).toBe(true)
    }
  })
}

test('CSV modes retain self-only authorization and reject missing grants and invalid delimiters', async ({ request }) => {
  expect((await request.get(EXPORT_PATH)).status()).toBe(401)
  const adminToken = await getAuthToken(request, 'admin')
  const fixture = await createAuditableDictionaryEntry(request, adminToken, { keyPrefix: 'regional-boundary' })
  let viewer: Awaited<ReturnType<typeof createMinimalRoleUser>> | undefined
  let denied: Awaited<ReturnType<typeof createMinimalRoleUser>> | undefined
  try {
    viewer = await createMinimalRoleUser(request, { label: 'csv-self-only', features: ['audit_logs.view_self'] })
    denied = await createMinimalRoleUser(request, { label: 'csv-no-audit', features: ['dictionaries.view'] })
    const filters = { resourceKind: DICTIONARY_ENTRY_RESOURCE_KIND, resourceId: fixture.entryId }
    for (const csvDelimiter of ['comma', 'semicolon'] as const) {
      const allowed = await exportActionLogs(request, adminToken, { ...filters, csvDelimiter })
      expect(allowed.status()).toBe(200)
      expect(parseAuditCsv(await allowed.text(), csvDelimiter).rows.length).toBeGreaterThan(0)
      const ownOnly = await exportActionLogs(request, viewer.token, { ...filters, csvDelimiter })
      expect(ownOnly.status()).toBe(200)
      expect(parseAuditCsv(await ownOnly.text(), csvDelimiter).rows).toEqual([])
      const noGrant = await exportActionLogs(request, denied.token, { ...filters, csvDelimiter })
      expect(noGrant.status()).toBe(403)
    }
    expect((await exportActionLogs(request, adminToken, { csvDelimiter: 'tab' })).status()).toBe(400)
    const repeated = await apiRequest(request, 'GET', `${EXPORT_PATH}?csvDelimiter=comma&csvDelimiter=semicolon`, { token: adminToken })
    expect(repeated.status()).toBe(400)
  } finally {
    if (denied) await denied.cleanup()
    if (viewer) await viewer.cleanup()
    const deleted = await apiRequest(request, 'DELETE', `/api/dictionaries/${fixture.dictionaryId}`, { token: adminToken })
    expect(deleted.ok()).toBe(true)
  }
})
