import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices, login, setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ENTERPRISE_GDPR_NOTICE_ACK_COOKIE } from '@open-mercato/shared/lib/enterprise/gdpr-warning'

/**
 * TC-CRM-12620: People bulk delete uses locale-appropriate plural forms
 * (Polish one/few/many and English singular/plural) and localizes the
 * "Person not found" 404 error when a selected person was already deleted.
 */

async function dismissEnterpriseGdprNoticeIfVisible(page: Page) {
  const gdprRegion = page.getByRole('region', { name: /RODO|GDPR/i }).first()
  if (await gdprRegion.isVisible().catch(() => false)) {
    const dismissButton = gdprRegion.getByRole('button', { name: /Rozumiem|Got it|Dismiss|Zamknij|Close/i }).first()
    if (await dismissButton.isVisible().catch(() => false)) {
      await dismissButton.click().catch(() => undefined)
      await expect(gdprRegion).toBeHidden().catch(() => undefined)
    }
  }
}

async function selectPeopleAndOpenBulkDelete(
  page: Page,
  marker: string,
  names: string[],
  actionLabel: string,
) {
  await page.goto(`/backend/customers/people?search=${encodeURIComponent(marker)}`)
  // Wait for every expected row to render before dismissing overlays and checking boxes.
  for (const name of names) {
    await expect(page.getByRole('row', { name: new RegExp(name) })).toBeVisible()
  }
  await dismissEnterpriseGdprNoticeIfVisible(page)
  for (const name of names) {
    await dismissEnterpriseGdprNoticeIfVisible(page)
    const row = page.getByRole('row', { name: new RegExp(name) })
    const checkbox = row.getByRole('checkbox')
    await checkbox.scrollIntoViewIfNeeded()
    await checkbox.check()
  }
  await page.getByRole('button', { name: actionLabel, exact: true }).click()
}

test.describe('TC-CRM-12620: People bulk delete pluralization and localized not-found error', () => {
  test('DELETE and PUT /api/customers/people return localized not-found error for missing person', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const missingId = randomUUID()

    const plDelete = await apiRequest(request, 'DELETE', `/api/customers/people?id=${missingId}`, {
      token,
      headers: { Cookie: 'locale=pl' },
    })
    expect(plDelete.status()).toBe(404)
    const plDeleteBody = await readJsonSafe<{ error?: string }>(plDelete)
    expect(plDeleteBody?.error).toBe('Nie znaleziono osoby')

    const enDelete = await apiRequest(request, 'DELETE', `/api/customers/people?id=${missingId}`, {
      token,
      headers: { Cookie: 'locale=en' },
    })
    expect(enDelete.status()).toBe(404)
    const enDeleteBody = await readJsonSafe<{ error?: string }>(enDelete)
    expect(enDeleteBody?.error).toBe('Person not found')

    const plUpdate = await apiRequest(request, 'PUT', '/api/customers/people', {
      token,
      headers: { Cookie: 'locale=pl' },
      data: { id: missingId, firstName: 'Jan' },
    })
    expect(plUpdate.status()).toBe(404)
    const plUpdateBody = await readJsonSafe<{ error?: string }>(plUpdate)
    expect(plUpdateBody?.error).toBe('Nie znaleziono osoby')
  })

  test('renders Polish plural forms for 1, 2, and 5 people', async ({
    page,
    request,
    baseURL,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `TC12620PL-${randomUUID().slice(0, 8)}`
    const createdIds: string[] = []

    const createPeople = async (suffix: string, count: number) => {
      const created: Array<{ id: string; name: string }> = []
      for (let i = 1; i <= count; i += 1) {
        const name = `${marker}-${suffix}-${i}`
        const id = await createPersonFixture(request, token, {
          firstName: `${marker}-${suffix}`,
          lastName: `P${i}`,
          displayName: name,
        })
        createdIds.push(id)
        created.push({ id, name })
      }
      return created
    }

    try {
      await acknowledgeGlobalNotices(page, baseURL)
      await page.context().addCookies([{ name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE, value: 'ack', url: baseURL!, sameSite: 'Lax' }])
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })
      await page.goto(`/backend/customers/people?search=${encodeURIComponent(marker)}`)
      if (page.url().includes('/login')) {
        await login(page, 'admin')
        await page.context().addCookies([{ name: 'locale', value: 'pl', url: baseURL! }])
      }

      // 1) Singular (count = 1): "Usunąć 1 osobę?" and "Usunięto 1 osobę"
      const oneGroup = await createPeople('one', 1)
      await selectPeopleAndOpenBulkDelete(page, `${marker}-one`, oneGroup.map((p) => p.name), 'Usuń zaznaczone')
      const oneDialog = page.locator('dialog[open]')
      await expect(oneDialog).toContainText('Usunąć 1 osobę?')
      await oneDialog.getByRole('button', { name: 'Potwierdź', exact: true }).click()
      await expect(page.getByText('Usunięto 1 osobę', { exact: true })).toBeVisible()

      // 2) Few (count = 2): "Usunąć 2 osoby?", "Usunięto 2 osoby", undo banner "Usuń 2 osoby"
      const twoGroup = await createPeople('two', 2)
      await selectPeopleAndOpenBulkDelete(page, `${marker}-two`, twoGroup.map((p) => p.name), 'Usuń zaznaczone')
      const twoDialog = page.locator('dialog[open]')
      await expect(twoDialog).toContainText('Usunąć 2 osoby?')
      await twoDialog.getByRole('button', { name: 'Potwierdź', exact: true }).click()
      await expect(page.getByText('Usunięto 2 osoby', { exact: true })).toBeVisible()
      await expect(page.getByText('Usuń 2 osoby', { exact: true })).toBeVisible()

      // 3) Many (count = 5): "Usunąć 5 osób?", "Usunięto 5 osób", undo banner "Usuń 5 osób"
      const fiveGroup = await createPeople('five', 5)
      await selectPeopleAndOpenBulkDelete(page, `${marker}-five`, fiveGroup.map((p) => p.name), 'Usuń zaznaczone')
      const fiveDialog = page.locator('dialog[open]')
      await expect(fiveDialog).toContainText('Usunąć 5 osób?')
      await fiveDialog.getByRole('button', { name: 'Potwierdź', exact: true }).click()
      await expect(page.getByText('Usunięto 5 osób', { exact: true })).toBeVisible()
      await expect(page.getByText('Usuń 5 osób', { exact: true })).toBeVisible()
    } finally {
      for (const id of createdIds) {
        await deleteEntityIfExists(request, token, '/api/customers/people', id)
      }
    }
  })

  test('surfaces localized Polish not-found error on stale bulk delete', async ({
    page,
    request,
    baseURL,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `TC12620STALE-${randomUUID().slice(0, 8)}`
    const createdIds: string[] = []

    try {
      await acknowledgeGlobalNotices(page, baseURL)
      await page.context().addCookies([{ name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE, value: 'ack', url: baseURL!, sameSite: 'Lax' }])
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })
      await page.goto(`/backend/customers/people?search=${encodeURIComponent(marker)}`)
      if (page.url().includes('/login')) {
        await login(page, 'admin')
        await page.context().addCookies([{ name: 'locale', value: 'pl', url: baseURL! }])
      }

      const staleNames: string[] = []
      for (let i = 1; i <= 2; i += 1) {
        const name = `${marker}-p${i}`
        const id = await createPersonFixture(request, token, {
          firstName: marker,
          lastName: `P${i}`,
          displayName: name,
        })
        createdIds.push(id)
        staleNames.push(name)
      }

      await selectPeopleAndOpenBulkDelete(page, marker, staleNames, 'Usuń zaznaczone')
      const staleDialog = page.locator('dialog[open]')
      await expect(staleDialog).toContainText('Usunąć 2 osoby?')

      // Record programmatic flash events since FlashMessages displays the latest single toast.
      await page.evaluate(() => {
        const recorded: Array<{ message: string; type: string }> = []
        ;(window as unknown as { __tc12620Flashes?: typeof recorded }).__tc12620Flashes = recorded
        window.addEventListener('flash', (event) => {
          const detail = (event as CustomEvent<{ message?: string; type?: string }>).detail
          if (detail?.message) recorded.push({ message: detail.message, type: detail.type ?? 'info' })
        })
      })

      // Simulate deletion from another tab/session before confirming
      const preDelete = await apiRequest(request, 'DELETE', `/api/customers/people?id=${createdIds[1]}`, { token })
      expect(preDelete.ok()).toBe(true)

      await staleDialog.getByRole('button', { name: 'Potwierdź', exact: true }).click()
      await expect(page.getByText('Nie znaleziono osoby', { exact: true })).toBeVisible()
      await expect(page.getByText('Person not found', { exact: true })).toHaveCount(0)

      const flashes = await page.evaluate(() => (
        (window as unknown as { __tc12620Flashes?: Array<{ message: string; type: string }> }).__tc12620Flashes ?? []
      ))
      expect(flashes).toEqual(
        expect.arrayContaining([
          { message: 'Usunięto 1 z 2 osób; 1 nie powiodło się', type: 'warning' },
          { message: 'Nie znaleziono osoby', type: 'error' },
        ]),
      )
      await expect(page.getByRole('row', { name: new RegExp(staleNames[0]) })).toHaveCount(0)
    } finally {
      for (const id of createdIds) {
        await deleteEntityIfExists(request, token, '/api/customers/people', id)
      }
    }
  })

  test('renders English singular and plural forms for 1 and 2 people', async ({
    page,
    request,
    baseURL,
  }) => {
    const token = await getAuthToken(request, 'admin')
    const marker = `TC12620EN-${randomUUID().slice(0, 8)}`
    const createdIds: string[] = []

    const createPeople = async (suffix: string, count: number) => {
      const created: Array<{ id: string; name: string }> = []
      for (let i = 1; i <= count; i += 1) {
        const name = `${marker}-${suffix}-${i}`
        const id = await createPersonFixture(request, token, {
          firstName: `${marker}-${suffix}`,
          lastName: `P${i}`,
          displayName: name,
        })
        createdIds.push(id)
        created.push({ id, name })
      }
      return created
    }

    try {
      await acknowledgeGlobalNotices(page, baseURL)
      await page.context().addCookies([{ name: ENTERPRISE_GDPR_NOTICE_ACK_COOKIE, value: 'ack', url: baseURL!, sameSite: 'Lax' }])
      await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'en' })
      await page.goto(`/backend/customers/people?search=${encodeURIComponent(marker)}`)
      if (page.url().includes('/login')) {
        await login(page, 'admin')
        await page.context().addCookies([{ name: 'locale', value: 'en', url: baseURL! }])
      }

      const oneGroup = await createPeople('one', 1)
      await selectPeopleAndOpenBulkDelete(page, `${marker}-one`, oneGroup.map((p) => p.name), 'Delete selected')
      const oneDialog = page.locator('dialog[open]')
      await expect(oneDialog).toContainText('Delete 1 person?')
      await oneDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(page.getByText('1 person deleted', { exact: true })).toBeVisible()

      const twoGroup = await createPeople('two', 2)
      await selectPeopleAndOpenBulkDelete(page, `${marker}-two`, twoGroup.map((p) => p.name), 'Delete selected')
      const twoDialog = page.locator('dialog[open]')
      await expect(twoDialog).toContainText('Delete 2 people?')
      await twoDialog.getByRole('button', { name: 'Confirm', exact: true }).click()
      await expect(page.getByText('2 people deleted', { exact: true })).toBeVisible()
      await expect(page.getByText('Delete 2 people', { exact: true })).toBeVisible()
    } finally {
      for (const id of createdIds) {
        await deleteEntityIfExists(request, token, '/api/customers/people', id)
      }
    }
  })
})
