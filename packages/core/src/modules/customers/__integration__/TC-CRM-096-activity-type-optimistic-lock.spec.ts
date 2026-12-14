import { expect, test as base, type APIRequestContext, type Locator, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { randomUUID } from 'node:crypto'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { ACTIVITY_TYPE_DEFAULTS } from '../lib/dictionaryDefaults'
import type { ScopedCalendarEventType } from '../lib/calendar/eventTypeResolver'

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'entities'] }

const CATALOG_PATH = '/api/customers/activity-types'
const DICTIONARY_PATH = '/api/customers/dictionaries/activity-types'
const SETTINGS_PATH = '/backend/config/customers#customer-dictionary-activity-types'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'
const TYPE_KEY = 'note'
const FIRST_LABEL = 'Note (first tab)'
const STALE_LABEL = 'Note (stale tab)'

type NoteFixture = {
  path: string
  token: string
  tenantId: string
  organizationId: string
  version: string
}

function scopeHeaders(tenantId: string, organizationId: string) {
  return { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${organizationId}` }
}

const test = base.extend<{ note: NoteFixture }>({
  note: async ({ request }, runTest) => {
    const token = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(await getAuthToken(request, 'admin'))
    const defaults = ACTIVITY_TYPE_DEFAULTS.find((entry) => entry.value === TYPE_KEY)
    if (!defaults) throw new Error('The built-in Note activity type is missing')
    const organization = await apiRequest(request, 'POST', '/api/directory/organizations', {
      token,
      data: { tenantId, name: `QA Note optimistic locking ${randomUUID()}` },
    })
    expect(organization.status(), await organization.text()).toBe(201)
    const { id: organizationId } = await organization.json() as { id: string }
    const headers = scopeHeaders(tenantId, organizationId)
    let entryId: string | undefined

    try {
      const created = await apiRequest(request, 'POST', DICTIONARY_PATH, {
        token, headers, data: { ...defaults, behavior: null },
      })
      expect(created.status(), await created.text()).toBe(201)
      const entry = await created.json() as { id: string; updatedAt: string; organizationId: string }
      entryId = entry.id
      expect(entry.organizationId).toBe(organizationId)
      expect(entry.updatedAt).toBeTruthy()
      const fixture = { path: `${DICTIONARY_PATH}/${entryId}`, token, tenantId, organizationId, version: entry.updatedAt }
      expect(await readNoteType(request, fixture)).toMatchObject({ updatedAt: null })
      await runTest(fixture)
    } finally {
      try {
        if (entryId) {
          const current = await apiRequest(request, 'GET', DICTIONARY_PATH, { token, headers })
          expect(current.status(), await current.text()).toBe(200)
          const { items } = await current.json() as { items: Array<{ id: string; updatedAt: string }> }
          const owned = items.find((item) => item.id === entryId)
          if (!owned?.updatedAt) throw new Error('Could not find the test-owned Note version for cleanup')
          const deleted = await apiRequest(request, 'DELETE', `${DICTIONARY_PATH}/${entryId}`, {
            token, headers: { ...headers, [LOCK_HEADER]: owned.updatedAt },
          })
          expect(deleted.status(), await deleted.text()).toBe(200)
        }
      } finally {
        const deleted = await apiRequest(request, 'DELETE', `/api/directory/organizations?id=${organizationId}`, { token })
        expect(deleted.ok(), await deleted.text()).toBe(true)
      }
    }
  },
})

async function readNoteType(request: APIRequestContext, { token, tenantId, organizationId }: NoteFixture) {
  const response = await apiRequest(request, 'GET', `${CATALOG_PATH}?organizationId=${organizationId}`, {
    token, headers: scopeHeaders(tenantId, organizationId),
  })
  expect(response.status()).toBe(200)
  const { items } = await response.json() as { items: ScopedCalendarEventType[] }
  return items.find((item) => item.key === TYPE_KEY)
}

async function openNoteEditor(page: Page): Promise<Locator> {
  const row = page.getByRole('row').filter({ has: page.getByRole('cell', { name: TYPE_KEY, exact: true }) })
  await row.getByRole('button', { name: 'Open actions' }).click()
  await page.getByRole('menuitem', { name: 'Configure' }).click()
  return page.getByRole('dialog', { name: 'Configure' })
}

async function saveNote(page: Page, dialog: Locator, path: string) {
  const [patch] = await Promise.all([
    page.waitForRequest((request) => request.method() === 'PATCH' && new URL(request.url()).pathname === path),
    dialog.getByRole('button', { name: 'Save', exact: true }).click(),
  ])
  return { patch, response: await patch.response() }
}

test('TC-CRM-096: first edit of a built-in activity type rejects a stale second save', async ({ page, context, request, note }) => {
  await acknowledgeGlobalNotices(page)
  const url = process.env.BASE_URL || 'http://localhost:3000'
  await context.addCookies([
    { name: 'auth_token', value: note.token, url, httpOnly: true, sameSite: 'Lax' },
    { name: 'om_selected_tenant', value: note.tenantId, url, sameSite: 'Lax' },
    { name: 'om_selected_org', value: note.organizationId, url, sameSite: 'Lax' },
  ])
  const stalePage = await context.newPage()
  await Promise.all([page.goto(SETTINGS_PATH), stalePage.goto(SETTINGS_PATH)])
  const firstDialog = await openNoteEditor(page)
  const staleDialog = await openNoteEditor(stalePage)
  await firstDialog.getByRole('textbox', { name: /^Label\b/ }).fill(FIRST_LABEL)
  await firstDialog.getByRole('checkbox', { name: 'Priority', exact: true }).check()
  await staleDialog.getByRole('textbox', { name: /^Label\b/ }).fill(STALE_LABEL)

  const first = await saveNote(page, firstDialog, note.path)
  expect(await first.patch.headerValue(LOCK_HEADER)).toBe(note.version)
  expect(first.response?.status()).toBe(200)

  const stale = await saveNote(stalePage, staleDialog, note.path)
  expect(await stale.patch.headerValue(LOCK_HEADER)).toBe(note.version)
  expect(stale.response?.status()).toBe(409)
  await expect(stalePage.getByTestId('record-conflict-banner')).toBeVisible()

  expect(await readNoteType(request, note)).toMatchObject({
    label: FIRST_LABEL,
    behavior: { fields: { priority: true } },
  })
})
