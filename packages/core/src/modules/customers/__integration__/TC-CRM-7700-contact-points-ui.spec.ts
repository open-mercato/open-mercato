import { randomUUID } from 'node:crypto'
import type { Locator, Page, Request, Response } from '@playwright/test'
import { z } from 'zod'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { acknowledgeGlobalNotices } from '@open-mercato/core/helpers/integration/auth'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import {
  contactPointListResponseSchema, contactPointCreateResponseSchema, contactPointUpdateResponseSchema,
  contactPointDeleteResponseSchema, contactPointReconcileResponseSchema, contactPointTypeOptionsResponseSchema,
} from '../lib/contactPoints/responseSchemas'
import {
  contactPath, copyEmail, email, expect, legacyOnly, parentPath, test, type ContactFixtures, type ParentKind,
} from './helpers/contactPoints'

export const integrationMeta = {
  dependsOnModules: ['customers', 'auth', 'directory', 'audit_logs'],
  optionalModules: ['record_locks'],
}

const reconcilePath = contactPath + '/reconcile'
const pendingHint = 'Stored on the record; added to this list when you next change contact points.'
const projectionNotice = 'The primary contact changed while you were editing this profile.'
const recordLockSettingsPath = '/api/record_locks/settings'
const recordLockSettingsSchema = z.object({ settings: z.object({ enabled: z.boolean() }).passthrough() })
const dictionaryHint = 'Built-in types are used while this list is empty. Adding a type saves them to this organization.'

async function session(page: Page, baseURL: string | undefined, token: string, selectedOrg?: string) {
  if (!baseURL) throw new Error('[internal] Playwright requires a baseURL')
  const { organizationId, tenantId } = getTokenContext(token)
  await acknowledgeGlobalNotices(page)
  await page.context().addCookies([
    { name: 'auth_token', value: token, url: baseURL, httpOnly: true },
    { name: 'om_selected_org', value: selectedOrg ?? organizationId, url: baseURL },
    { name: 'om_selected_tenant', value: tenantId, url: baseURL },
    { name: 'locale', value: 'en', url: baseURL },
  ])
}

const pointMutations = {
  POST: contactPointCreateResponseSchema, PUT: contactPointUpdateResponseSchema, DELETE: contactPointDeleteResponseSchema,
}

type OperationHeader = 'issued' | 'absent'

async function responseFor(page: Page, method: keyof typeof pointMutations | 'PATCH', path = contactPath, operation: OperationHeader = 'issued') {
  const response = await page.waitForResponse((candidate) =>
    candidate.request().method() === method && new URL(candidate.url()).pathname === path)
  if (response.ok() && path === contactPath && method !== 'PATCH') {
    pointMutations[method].parse(await response.json())
    if (operation === 'issued') expect(response.headers()['x-om-operation']).toBeTruthy()
    else expect(response.headers()['x-om-operation']).toBeUndefined()
  }
  if (response.ok() && path === reconcilePath) {
    contactPointReconcileResponseSchema.parse(await response.json())
    expect(response.headers()['x-om-operation']).toBeUndefined()
  }
  return response
}

async function pointsTab(page: Page, kind: ParentKind, id: string) {
  const section = kind === 'person' ? 'people-v2' : 'companies-v2'
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => {
      const url = new URL(candidate.url())
      return candidate.request().method() === 'GET' && url.pathname === contactPath && url.searchParams.get('entityId') === id
    }),
    page.goto(`/backend/customers/${section}/${id}?tab=contact-points`),
  ])
  expect(response.ok()).toBe(true)
  contactPointListResponseSchema.parse(await response.json())
  await expect(page.getByRole('tab', { name: 'Contact points', exact: true })).toHaveAttribute('aria-selected', 'true')
}

function traffic(page: Page) {
  const requests: Request[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (pathname === contactPath || pathname.startsWith(contactPath + '/')) requests.push(request)
  })
  return {
    requests,
    writes: () => requests.filter((request) => request.method() !== 'GET').map((request) =>
      new URL(request.url()).pathname === reconcilePath ? 'reconcile' : request.method()),
  }
}

function rowFor(page: Page, value: string) {
  return page.getByRole('row').filter({ has: page.getByRole('cell', { name: value, exact: true }) })
}

async function rowAction(page: Page, value: string, action: string) {
  await expect(page.getByRole('button', { name: 'Add contact point', exact: true })).toBeEnabled()
  await rowFor(page, value).getByRole('button', { name: 'Open actions' }).click()
  await page.getByRole('menuitem', { name: action, exact: true }).click()
}

const valueField = (dialog: Locator) => dialog.getByRole('textbox', { name: /^Value\b/ })
const save = (dialog: Locator) => dialog.getByRole('button', { name: 'Save', exact: true }).click()

async function addDialog(page: Page, value: string) {
  await page.getByRole('button', { name: 'Add contact point', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Add contact point' })
  await valueField(dialog).fill(value)
  return dialog
}

async function makePrimary(page: Page, oldValue: string, newValue: string) {
  await rowAction(page, newValue, 'Make primary')
  const confirm = page.getByRole('alertdialog', { name: 'Make primary' })
  await expect(confirm).toContainText(`Change the default destination from ${oldValue} to ${newValue}?`)
  return confirm.getByRole('button', { name: 'Make primary', exact: true })
}

async function expectConflict(page: Page, response: Response) {
  expect(response.status()).toBe(409)
  expect((await response.json()).code).toMatch(/^(optimistic_lock_conflict|record_lock_conflict)$/)
  await expect(page.getByTestId('record-conflict-banner').or(page.getByTestId('record-lock-conflict-dialog')).first()).toBeVisible()
}

async function recordLocks(cp: ContactFixtures, enabled: boolean) {
  const token = cp.superToken
  const response = await apiRequest(cp.request, 'GET', recordLockSettingsPath, { token })
  if (response.status() === 404) return false
  expect(response.status()).toBe(200)
  const { settings } = recordLockSettingsSchema.parse(await readJsonSafe(response))
  cp.defer(async () => {
    const restored = await apiRequest(cp.request, 'POST', recordLockSettingsPath, { token, data: settings })
    expect(restored.status()).toBe(200)
  })
  const data = enabled
    ? { ...settings, enabled: true, strategy: 'optimistic', allowIncomingOverride: true, enabledResources: ['customers.contact_point'] }
    : { ...settings, enabled: false }
  const changed = await apiRequest(cp.request, 'POST', recordLockSettingsPath, { token, data })
  expect(changed.status()).toBe(200)
  return true
}

async function changeFirstName(page: Page) {
  const firstName = page.getByRole('textbox', { name: /first name/i })
  if (!await firstName.isVisible()) await page.getByRole('button', { name: 'Expand form panel' }).click()
  const draft = `Draft ${randomUUID()}`
  await firstName.fill(draft)
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
  return { firstName, draft }
}

test.beforeEach(async ({ page, baseURL, cp }) => {
  test.slow()
  await page.setViewportSize({ width: 1680, height: 1000 })
  await session(page, baseURL, cp.token)
})

test('adds, edits and promotes on page two, then deletes the primary without choosing a fallback', async ({ cp, page }) => {
  const original = email('original')
  const entityId = await cp.parent('company', { primaryEmail: original })
  const { pageSize } = await cp.list(entityId)
  for (let index = 0; index < pageSize; index++) await cp.add(entityId, email('secondary'))
  await pointsTab(page, 'company', entityId)
  const [secondPage] = await Promise.all([
    page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === contactPath && url.searchParams.get('entityId') === entityId && url.searchParams.get('page') === '2'
    }), page.getByRole('button', { name: 'Next page' }).click(),
  ])
  expect(contactPointListResponseSchema.parse(await secondPage.json())).toMatchObject({ page: 2, primaries: { email: { value: original } } })
  await expect(rowFor(page, original)).toHaveCount(0)

  const added = email('added')
  const create = await addDialog(page, added)
  await save(create)
  await expect(rowFor(page, added)).toBeVisible()
  const duplicate = await addDialog(page, added)
  const [rejected] = await Promise.all([responseFor(page, 'POST'), save(duplicate)])
  expect(rejected.status()).toBe(409)
  const duplicateMessage = 'This contact value already exists on this record.'
  await expect(duplicate.getByText(duplicateMessage)).toBeVisible()
  await expect(page.getByText(duplicateMessage)).toHaveCount(1)
  await expect(valueField(duplicate)).toHaveValue(added)
  await duplicate.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(duplicate).toHaveCount(0)
  await rowAction(page, added, 'Edit contact point')
  const edit = page.getByRole('dialog', { name: 'Edit contact point' })
  await expect(edit.getByRole('combobox', { name: /^Kind\b/ })).toHaveCount(0)
  const editType = edit.getByRole('combobox', { name: /^Type\b/ })
  await expect(editType).toBeFocused()
  await expect(editType).toHaveAttribute('aria-expanded', 'false')
  await editType.click()
  await expect(editType).toHaveAttribute('aria-expanded', 'true')
  await page.getByRole('option', { name: 'Billing', exact: true }).click()
  await expect(editType).toHaveValue('Billing')
  const edited = email('edited')
  await valueField(edit).fill(edited)
  const [update] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), save(edit)])
  expect(update.ok()).toBe(true)
  expect(Object.keys(update.request().postDataJSON()).sort()).toEqual(['entityUpdatedAt', 'id', 'type', 'value'])
  expect(update.request().postDataJSON().type).toBe('billing')
  expect(update.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBeTruthy()
  await expect(rowFor(page, edited)).toBeVisible()
  await expect(rowFor(page, original)).toHaveCount(0)

  const promote = await makePrimary(page, original, edited)
  const [promotion] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), promote.click()])
  expect(promotion.ok()).toBe(true)
  await expect(page.getByRole('link', { name: edited, exact: true })).toHaveAttribute('href', `mailto:${edited}`)
  await expect(rowFor(page, edited)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add contact point', exact: true })).toBeEnabled()
  await page.getByRole('button', { name: 'Previous page' }).click()
  await expect(rowFor(page, edited).getByRole('cell', { name: 'Primary', exact: true })).toBeVisible()
  await expect(rowFor(page, original)).toBeVisible()
  await expect(rowFor(page, original).getByRole('cell', { name: 'Primary', exact: true })).toHaveCount(0)

  await rowAction(page, edited, 'Delete contact point')
  const confirm = page.getByRole('alertdialog', { name: 'Delete contact point' })
  await expect(confirm).toContainText(`Delete ${edited}? No default destination will remain for this kind.`)
  const [deletion] = await Promise.all([
    responseFor(page, 'DELETE'), confirm.getByRole('button', { name: 'Delete contact point', exact: true }).click(),
  ])
  expect(deletion.ok()).toBe(true)
  const promoted = await promotion.json()
  expect(Object.fromEntries(new URL(deletion.url()).searchParams)).toEqual({ id: promoted.item.id, entityUpdatedAt: promoted.entityUpdatedAt })
  expect(deletion.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(promoted.item.updatedAt)
  await expect(rowFor(page, edited)).toHaveCount(0)
  await expect(rowFor(page, original)).toBeVisible()
  await expect(page.getByRole('link', { name: edited, exact: true })).toHaveCount(0)
  expect((await cp.list(entityId)).primaries.email).toBeNull()
})

test('Manage materializes a pending primary only after the user acts', async ({ cp, page }) => {
  const pending = email('legacy')
  const entityId = await cp.parent('company', { primaryEmail: pending })
  await legacyOnly(entityId)
  const observed = traffic(page)
  await pointsTab(page, 'company', entityId)
  await expect(page.getByText(pendingHint, { exact: true })).toBeVisible()
  await expect(page.getByText('No contact points yet', { exact: true })).toBeVisible()
  await expect(rowFor(page, pending)).toHaveCount(0)
  expect(observed.writes()).toEqual([])
  const [response] = await Promise.all([
    responseFor(page, 'POST', reconcilePath), page.getByRole('button', { name: 'Manage', exact: true }).click(),
  ])
  expect(response.ok()).toBe(true)
  expect(response.request().postDataJSON()).toEqual({ entityId, kinds: ['email'] })
  await expect(rowFor(page, pending).getByRole('button', { name: 'Open actions' })).toBeVisible()
  await expect(rowFor(page, pending).getByRole('cell', { name: 'Primary', exact: true })).toBeVisible()
  await expect(page.getByText(pendingHint)).toHaveCount(0)
  await expect.poll(() => observed.writes()).toEqual(['reconcile'])
})

test('opening and cancelling Add never writes, and keyboard submit reconciles only the selected kind before creating', async ({ page, cp }) => {
  const entityId = await cp.parent('person', { primaryEmail: email(), primaryPhone: '+12025550129' })
  await legacyOnly(entityId)
  const observed = traffic(page)
  await pointsTab(page, 'person', entityId)
  const value = '+12025550138'
  const cancelled = await addDialog(page, value)
  await cancelled.press('Escape')
  await expect(cancelled).toBeHidden()
  const dialog = await addDialog(page, value)
  await dialog.getByRole('combobox', { name: /^Kind\b/ }).click()
  await page.getByRole('option', { name: 'Phone', exact: true }).click()
  expect(observed.writes()).toEqual([])
  const [reconcile, create] = await Promise.all([
    responseFor(page, 'POST', reconcilePath), responseFor(page, 'POST'),
    valueField(dialog).press('Control+Enter'),
  ])
  expect(reconcile.request().postDataJSON()).toEqual({ entityId, kinds: ['phone'] })
  expect(reconcile.ok()).toBe(true)
  expect(create.status()).toBe(201)
  expect(create.request().postDataJSON()).toEqual({
    entityId, kind: 'phone', type: null, value, isPrimary: false, entityUpdatedAt: (await reconcile.json()).entityUpdatedAt,
  })
  await expect(dialog).toBeHidden()
  await expect(rowFor(page, value)).toBeVisible()
  const beforeCreate = observed.requests.slice(observed.requests.indexOf(reconcile.request()) + 1, observed.requests.indexOf(create.request()))
  expect(beforeCreate.some((request) => request.method() === 'GET' && new URL(request.url()).pathname === contactPath)).toBe(true)
  await expect.poll(() => observed.writes()).toEqual(['reconcile', 'POST'])
  expect((await cp.list(entityId)).reconciliation).toEqual({ email: 'required', phone: 'reconciled' })
})

test('editing a row replaced by reconciliation stops at the changed-row notice', async ({ cp, page }) => {
  const old = email('old')
  const current = email('current')
  const entityId = await cp.parent('person', { primaryEmail: old })
  const donor = await cp.parent('person', { primaryEmail: current })
  await copyEmail(entityId, donor)
  const observed = traffic(page)
  await pointsTab(page, 'person', entityId)
  await expect(rowFor(page, old)).toBeVisible()
  await rowAction(page, old, 'Edit contact point')
  await expect(page.getByText('This contact point changed. Review the list and try again.')).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Edit contact point' })).toHaveCount(0)
  await expect(rowFor(page, current)).toBeVisible()
  await expect(rowFor(page, old)).toHaveCount(0)
  await expect.poll(() => observed.writes()).toEqual(['reconcile'])
})

test('a view-only user can read a pending summary and a stored row without write actions', async ({ cp, page, baseURL }) => {
  const entityId = await cp.parent('person', { primaryEmail: email() })
  await legacyOnly(entityId)
  const stored = '+12025550156'
  await cp.add(entityId, stored, { kind: 'phone' })
  const viewer = await cp.user(['customers.people.view'])
  await session(page, baseURL, viewer.token)
  const observed = traffic(page)
  await pointsTab(page, 'person', entityId)
  await expect(page.getByText(pendingHint)).toBeVisible()
  await expect(rowFor(page, stored)).toBeVisible()
  await expect(rowFor(page, stored).getByRole('button', { name: 'Open actions' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Add contact point|Manage)$/ })).toHaveCount(0)
  expect(observed.writes()).toEqual([])
  expect((await cp.list(entityId)).reconciliation.email).toBe('required')
})

test('a manager with a two-organization grant adds a contact in the allowed organization they selected', async ({ cp, page, baseURL }) => {
  const home = cp.scope.organizationId
  const other = await cp.organization()
  const manager = await cp.user(['customers.companies.view', 'customers.companies.manage'], home, [home, other])
  const entityId = await cp.parent('company', {}, other)
  await session(page, baseURL, manager.token, other)
  await pointsTab(page, 'company', entityId)
  const value = email('other-org')
  const dialog = await addDialog(page, value)
  const [response] = await Promise.all([responseFor(page, 'POST'), save(dialog)])
  expect(response.status()).toBe(201)
  await expect(rowFor(page, value)).toBeVisible()
  expect((await cp.as(cp.superToken, other).list(entityId)).items).toEqual([expect.objectContaining({ value, entityId })])
})

for (const grant of ['both organizations', 'only its home organization'] as const) {
test(`a manager granted ${grant} finds no record in another organization under the all-organizations selection`, async ({ cp, page, baseURL }) => {
  const home = cp.scope.organizationId
  const other = await cp.organization()
  const manager = await cp.user(['customers.companies.view', 'customers.companies.manage'], home,
    grant === 'both organizations' ? [home, other] : [home])
  const entityId = await cp.parent('company', { primaryEmail: email('all-orgs') }, other)
  await legacyOnly(entityId)
  await session(page, baseURL, manager.token, '__all__')
  const observed = traffic(page)
  const [detail] = await Promise.all([
    page.waitForResponse((candidate) =>
      candidate.request().method() === 'GET' && new URL(candidate.url()).pathname === `${parentPath('company')}/${entityId}`),
    page.goto(`/backend/customers/companies-v2/${entityId}?tab=contact-points`),
  ])
  expect(detail.status()).toBe(404)
  await expect(page.getByText('Company not found.', { exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Contact points', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^(Add contact point|Manage)$/ })).toHaveCount(0)
  expect(observed.requests).toEqual([])
  const stored = await cp.as(cp.superToken, other).list(entityId)
  expect(stored.items).toEqual([])
  expect(stored.reconciliation.email).toBe('required')
})
}

test('adding a primary waits for a new submit when another manager replaces the pending primary', async ({ cp, page, baseURL }) => {
  const old = email('legacy')
  const replacement = email('replacement')
  const desired = email('draft')
  const entityId = await cp.parent('person', { primaryEmail: old })
  await legacyOnly(entityId)
  const manager = await cp.user(['customers.people.view', 'customers.people.manage'])
  await session(page, baseURL, manager.token)
  const observed = traffic(page)
  await pointsTab(page, 'person', entityId)
  await expect(page.getByText(`Email · ${old}`)).toBeVisible()
  const dialog = await addDialog(page, desired)
  const toggle = dialog.getByRole('switch', { name: 'Primary' })
  await toggle.click()
  expect((await cp.profile('person', entityId, { primaryEmail: replacement })).ok()).toBe(true)

  await save(dialog)
  await expect(dialog.getByText(`Contact details were updated; review and submit again. Current primary: ${replacement}.`)).toBeVisible()
  await expect(valueField(dialog)).toHaveValue(desired)
  await expect(toggle).toBeChecked()
  await expect.poll(() => observed.writes()).toEqual(['reconcile'])
  const [submitted] = await Promise.all([responseFor(page, 'POST'), save(dialog)])
  expect(submitted.status()).toBe(201)
  await expect(rowFor(page, desired).getByRole('cell', { name: 'Primary', exact: true })).toBeVisible()
  await expect(rowFor(page, replacement)).toBeVisible()
  await expect(rowFor(page, replacement).getByRole('cell', { name: 'Primary', exact: true })).toHaveCount(0)
  await expect.poll(() => observed.writes()).toEqual(['reconcile', 'POST'])
})

for (const requiredAtOpen of [false, true]) {
  test(`raw projection drift reconciles at most once per submit when initially ${requiredAtOpen ? 'required' : 'reconciled'}`, async ({ page, cp }) => {
    const original = email('original')
    const replacement = email('drift')
    const draft = email('draft')
    const entityId = await cp.parent('person', { primaryEmail: original })
    const donor = await cp.parent('person', { primaryEmail: replacement })
    if (requiredAtOpen) await legacyOnly(entityId)
    const observed = traffic(page)
    await pointsTab(page, 'person', entityId)
    const dialog = await addDialog(page, draft)
    let driftTo: string | null = donor
    await page.route((url) => url.pathname === contactPath, async (route) => {
      if (route.request().method() === 'POST' && driftTo) {
        await copyEmail(entityId, driftTo)
        driftTo = null
      }
      await route.continue()
    })
    const [rejected] = await Promise.all([responseFor(page, 'POST'), save(dialog)])
    expect(rejected.status()).toBe(409)
    expect(await rejected.json()).toMatchObject({ code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind: 'email' })
    await expect(dialog.getByText(`Contact details were updated; review and submit again. Current primary: ${replacement}.`)).toBeVisible()
    await expect(valueField(dialog)).toHaveValue(draft)
    await expect.poll(() => observed.writes()).toEqual(requiredAtOpen ? ['reconcile', 'POST'] : ['POST', 'reconcile'])
    const state = await cp.list(entityId)
    expect(state.reconciliation.email).toBe(requiredAtOpen ? 'required' : 'reconciled')
    expect(state.items.map((row) => row.value)).not.toContain(draft)
    if (!requiredAtOpen) {
      const next = email('second-drift')
      driftTo = await cp.parent('person', { primaryEmail: next })
      const [secondRejection] = await Promise.all([responseFor(page, 'POST'), save(dialog)])
      expect(secondRejection.status()).toBe(409)
      expect(await secondRejection.json()).toMatchObject({ code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind: 'email' })
      await expect(dialog.getByText(`Contact details were updated; review and submit again. Current primary: ${next}.`)).toBeVisible()
      await expect(valueField(dialog)).toHaveValue(draft)
      await expect.poll(() => observed.writes()).toEqual(['POST', 'reconcile', 'POST', 'reconcile'])
      const [final] = await Promise.all([responseFor(page, 'POST'), save(dialog)])
      expect(final.status()).toBe(201)
      await expect(dialog).toBeHidden()
      await expect(rowFor(page, draft)).toBeVisible()
      await expect.poll(() => observed.writes()).toEqual(['POST', 'reconcile', 'POST', 'reconcile', 'POST'])
    }
  })
}

async function staleRowEdit(cp: ContactFixtures, page: Page) {
  const entityId = await cp.parent('company')
  const original = email('original')
  const { item } = await cp.add(entityId, original)
  await pointsTab(page, 'company', entityId)
  await rowAction(page, original, 'Edit contact point')
  const dialog = page.getByRole('dialog', { name: 'Edit contact point' })
  const draft = email('draft')
  await valueField(dialog).fill(draft)
  const winner = email('winner')
  await cp.edit(item.id, { value: winner }, item.updatedAt)
  return { entityId, item, dialog, draft, winner }
}

test('a stale row edit surfaces a shared conflict and retains the unsaved value', async ({ cp, page }) => {
  await recordLocks(cp, false)
  const { entityId, item, dialog, draft, winner } = await staleRowEdit(cp, page)
  const [stale] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), save(dialog)])
  expect(stale.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(item.updatedAt)
  await expectConflict(page, stale)
  await expect(page.getByTestId('record-conflict-banner')).toBeVisible()
  await expect(valueField(dialog)).toHaveValue(draft)
  expect((await cp.list(entityId)).items[0].value).toBe(winner)
})

test('with record locks a stale row edit asks first, keeps the draft and saves it on Keep my changes', async ({ cp, page }) => {
  test.skip(!await recordLocks(cp, true), `Record locks module is not enabled: GET ${recordLockSettingsPath} returned 404`)
  const { entityId, dialog, draft, winner } = await staleRowEdit(cp, page)
  const writes: Request[] = []
  page.on('request', (outgoing) => {
    if (outgoing.method() === 'PUT' && new URL(outgoing.url()).pathname === contactPath) writes.push(outgoing)
  })
  const conflict = page.getByRole('dialog', { name: 'Conflict detected', exact: true })
  await save(dialog)
  await expect(conflict).toBeVisible()
  await conflict.getByRole('button', { name: 'Keep editing' }).click()
  await expect(conflict).toBeHidden()
  await expect(valueField(dialog)).toHaveValue(draft)
  expect(writes).toHaveLength(0)
  expect((await cp.list(entityId)).items[0].value).toBe(winner)
  await save(dialog)
  await expect(conflict).toBeVisible()
  const [resolved] = await Promise.all([
    responseFor(page, 'PUT', contactPath, 'issued'),
    conflict.getByRole('button', { name: 'Keep my changes' }).click(),
  ])
  expect(resolved.status()).toBe(200)
  expect(await resolved.request().headerValue('x-om-record-lock-resolution')).toBe('accept_mine')
  await expect(dialog).toBeHidden()
  expect(writes).toHaveLength(1)
  expect((await cp.list(entityId)).items[0].value).toBe(draft)
})

test('two tabs promoting different rows from the same parent version produce one winner', async ({ page, cp }) => {
  const original = email('original')
  const entityId = await cp.parent('company', { primaryEmail: original })
  const first = email('first')
  const second = email('second')
  await cp.add(entityId, first)
  await cp.add(entityId, second)
  const other = await page.context().newPage()
  try {
    await Promise.all([pointsTab(page, 'company', entityId), pointsTab(other, 'company', entityId)])
    const [confirmFirst, confirmSecond] = await Promise.all([
      makePrimary(page, original, first), makePrimary(other, original, second),
    ])
    const [winner] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), confirmFirst.click()])
    expect(winner.ok()).toBe(true)
    const [loser] = await Promise.all([responseFor(other, 'PUT', contactPath, 'issued'), confirmSecond.click()])
    expect(loser.request().postDataJSON().entityUpdatedAt).toBe(winner.request().postDataJSON().entityUpdatedAt)
    await expectConflict(other, loser)
    expect((await cp.list(entityId)).primaries.email?.value).toEqual(first)
  } finally {
    await other.close()
  }
})

test('a dirty profile keeps its draft and stale version after a promotion changes the projection', async ({ cp, page }) => {
  const old = email('original')
  const secondary = email('secondary')
  const entityId = await cp.parent('person', { primaryEmail: old })
  await cp.add(entityId, secondary)
  await pointsTab(page, 'person', entityId)
  const { firstName, draft } = await changeFirstName(page)
  const confirm = await makePrimary(page, old, secondary)
  const [promotion] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), confirm.click()])
  expect(promotion.ok()).toBe(true)
  await expect(page.getByText(projectionNotice)).toBeVisible()
  await expect(firstName).toHaveValue(draft)
  const [profile] = await Promise.all([
    responseFor(page, 'PUT', parentPath('person')), page.getByRole('button', { name: 'Save', exact: true }).click(),
  ])
  expect(profile.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(promotion.request().postDataJSON().entityUpdatedAt)
  await expectConflict(page, profile)
  await expect(firstName).toHaveValue(draft)
  expect((await cp.list(entityId)).primaries.email?.value).toBe(secondary)
})

test('saving the profile refreshes the contact-point version so a following promotion does not conflict', async ({ cp, page }) => {
  const old = email('original')
  const secondary = email('secondary')
  const entityId = await cp.parent('person', { primaryEmail: old })
  await cp.add(entityId, secondary)
  await pointsTab(page, 'person', entityId)
  const { firstName, draft } = await changeFirstName(page)
  const [profile, reload] = await Promise.all([
    responseFor(page, 'PUT', parentPath('person')),
    page.waitForResponse((candidate) => {
      const url = new URL(candidate.url())
      return candidate.request().method() === 'GET' && url.pathname === contactPath && url.searchParams.get('entityId') === entityId
    }),
    page.getByRole('button', { name: 'Save', exact: true }).click(),
  ])
  expect(profile.ok()).toBe(true)
  const saved = (await profile.json()).updatedAt
  expect(contactPointListResponseSchema.parse(await reload.json()).entityUpdatedAt).toBe(saved)
  await expect(firstName).toHaveValue(draft)
  const confirm = await makePrimary(page, old, secondary)
  const [promotion] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), confirm.click()])
  expect(promotion.ok()).toBe(true)
  expect(promotion.request().postDataJSON().entityUpdatedAt).toBe(saved)
  await expect(page.getByTestId('record-conflict-banner')).toHaveCount(0)
  expect((await cp.list(entityId)).primaries.email?.value).toBe(secondary)
})

test('company profile uses the acknowledged version when its overview refresh fails', async ({ cp, page }) => {
  const entityId = await cp.parent('company')
  const companyPath = parentPath('company')
  const overviewPath = `${companyPath}/${entityId}`
  const initialVersion = (await cp.list(entityId)).entityUpdatedAt
  await pointsTab(page, 'company', entityId)
  const displayName = page.getByRole('textbox', { name: /^Display name\b/ })
  const saveButton = page.getByRole('button', { name: 'Save', exact: true })
  if (!await displayName.isVisible()) await page.getByRole('button', { name: 'Expand form panel' }).click()
  await page.route((url) => url.pathname === overviewPath, async (route) => {
    await route.fulfill({ status: 503 })
  })

  await displayName.fill(`First save ${randomUUID()}`)
  const [firstSave] = await Promise.all([responseFor(page, 'PUT', companyPath), saveButton.click()])
  expect(firstSave.ok()).toBe(true)
  expect(firstSave.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(initialVersion)
  const { updatedAt } = z.object({ updatedAt: z.string().min(1) }).parse(await firstSave.json())
  expect(updatedAt).not.toBe(initialVersion)
  await expect(page.getByText('Could not refresh company details.', { exact: false })).toBeVisible()
  await expect(saveButton).toBeDisabled()

  const name = `Second save ${randomUUID()}`
  await displayName.fill(name)
  const [secondSave] = await Promise.all([responseFor(page, 'PUT', companyPath), saveButton.click()])
  expect(secondSave.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(updatedAt)
  expect(secondSave.ok()).toBe(true)
  const overview = await cp.call('GET', overviewPath)
  expect(overview.ok()).toBe(true)
  expect(await overview.json()).toMatchObject({ company: { displayName: name } })
})

test('editing a secondary after another manager renames the record preserves the dirty draft without a projection notice', async ({ cp, page, baseURL }) => {
  const entityId = await cp.parent('person', { primaryEmail: email('primary') })
  const secondary = email('secondary')
  await cp.add(entityId, secondary)
  const manager = await cp.user(['customers.people.view', 'customers.people.manage'])
  await session(page, baseURL, manager.token)
  await pointsTab(page, 'person', entityId)
  const { firstName, draft } = await changeFirstName(page)
  await rowAction(page, secondary, 'Edit contact point')
  const dialog = page.getByRole('dialog', { name: 'Edit contact point' })
  const edited = email('edited')
  await valueField(dialog).fill(edited)
  const displayName = `Renamed ${randomUUID()}`
  expect((await cp.profile('person', entityId, { displayName })).ok()).toBe(true)
  const [update] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), save(dialog)])
  expect(update.ok()).toBe(true)
  expect(await update.json()).toMatchObject({ projectionChanged: [] })
  await expect(rowFor(page, edited)).toBeVisible()
  await expect(firstName).toHaveValue(draft)
  await expect(page.getByText(projectionNotice)).toHaveCount(0)
  const profile = await cp.call('GET', `${parentPath('person')}/${entityId}`)
  expect(profile.ok()).toBe(true)
  expect(await profile.json()).toMatchObject({ person: { displayName } })
})

test('a dirty legacy profile advances its own reconciliation version and saves after adding a secondary', async ({ cp, page }) => {
  const primary = email('legacy')
  const entityId = await cp.parent('person', { primaryEmail: primary })
  await legacyOnly(entityId)
  await pointsTab(page, 'person', entityId)
  const { firstName, draft } = await changeFirstName(page)
  const secondary = email('secondary')
  const dialog = await addDialog(page, secondary)
  const [reconciled, created] = await Promise.all([
    responseFor(page, 'POST', reconcilePath), responseFor(page, 'POST'), save(dialog),
  ])
  expect(reconciled.ok()).toBe(true)
  const versions = await reconciled.json()
  expect(versions.previousEntityUpdatedAt).not.toBe(versions.entityUpdatedAt)
  expect(created.status()).toBe(201)
  await expect(rowFor(page, secondary)).toBeVisible()
  await expect(firstName).toHaveValue(draft)
  await expect(page.getByText(projectionNotice)).toHaveCount(0)
  const [saved] = await Promise.all([
    responseFor(page, 'PUT', parentPath('person')), page.getByRole('button', { name: 'Save', exact: true }).click(),
  ])
  expect(saved.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(versions.entityUpdatedAt)
  expect(saved.ok()).toBe(true)
  await page.reload()
  await expect(firstName).toHaveValue(draft)
  expect((await cp.list(entityId)).primaries.email?.value).toBe(primary)
})

test('a dirty profile keeps its old version when reconciliation discovers a projection the form never saw', async ({ cp, page }) => {
  const original = email('legacy')
  const replacement = email('replacement')
  const entityId = await cp.parent('person', { primaryEmail: original })
  const donor = await cp.parent('person', { primaryEmail: replacement })
  await legacyOnly(entityId)
  await pointsTab(page, 'person', entityId)
  const { firstName, draft } = await changeFirstName(page)
  const dialog = await addDialog(page, email('unsaved'))
  await copyEmail(entityId, donor)
  const [reconciled] = await Promise.all([responseFor(page, 'POST', reconcilePath), save(dialog)])
  expect(reconciled.ok()).toBe(true)
  const versions = await reconciled.json()
  expect(versions.projection.email).toBe(replacement)
  expect(versions.entityUpdatedAt).not.toBe(versions.previousEntityUpdatedAt)
  await expect(dialog.getByText(`Contact details were updated; review and submit again. Current primary: ${replacement}.`)).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(firstName).toHaveValue(draft)
  const [saved] = await Promise.all([
    responseFor(page, 'PUT', parentPath('person')), page.getByRole('button', { name: 'Save', exact: true }).click(),
  ])
  expect(saved.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(versions.previousEntityUpdatedAt)
  await expectConflict(page, saved)
  await expect(firstName).toHaveValue(draft)
  expect((await cp.list(entityId)).primaries.email?.value).toBe(replacement)
})

for (const kind of ['person', 'company'] as const) {
  test(`manages the ${kind} contact-type dictionary and finds its label in the contact-point picker`, async ({ cp, page, baseURL }) => {
    const organizationId = await cp.organization()
    const scoped = cp.as(cp.superToken, organizationId)
    await session(page, baseURL, cp.superToken, organizationId)
    const entityId = await cp.parent(kind, {}, organizationId)
    const title = kind === 'person' ? 'Person contact types' : 'Company contact types'
    const dictionaryPath = `/api/customers/dictionaries/${kind}_contact_types`
    cp.defer(async () => {
      const listed = await scoped.call('GET', dictionaryPath)
      expect(listed.ok()).toBe(true)
      const entries: { items: { id: string; organizationId: string }[] } = await listed.json()
      for (const entry of entries.items.filter((item) => item.organizationId === organizationId)) {
        expect((await scoped.call('DELETE', `${dictionaryPath}/${entry.id}?id=${entry.id}`)).ok()).toBe(true)
      }
    })
    await page.goto('/backend/config/customers')
    const section = page.getByRole('region', { name: title, exact: true })
    await expect(section.getByText(dictionaryHint, { exact: true })).toBeVisible()
    await section.getByRole('button', { name: 'Add entry', exact: true }).click()
    const add = page.getByRole('dialog', { name: 'Add entry' })
    const marker = randomUUID()
    const type = `qa-${marker}`
    const label = `Local ${kind} ${marker}`
    await valueField(add).fill(type)
    await add.getByRole('textbox', { name: 'Label', exact: true }).fill(label)
    const [added] = await Promise.all([responseFor(page, 'POST', dictionaryPath), save(add)])
    expect(added.status()).toBe(201)
    const dictionaryItemPath = `${dictionaryPath}/${(await added.json()).id}`
    const editedLabel = `Edited ${label}`
    await section.getByRole('cell', { name: label, exact: true }).click()
    const edit = page.getByRole('dialog', { name: 'Edit entry' })
    await edit.getByRole('textbox', { name: 'Label', exact: true }).fill(editedLabel)
    const [edited] = await Promise.all([responseFor(page, 'PATCH', dictionaryItemPath), save(edit)])
    expect(edited.ok()).toBe(true)
    await expect(section.getByRole('cell', { name: editedLabel, exact: true })).toBeVisible()
    await expect(section.getByText(dictionaryHint)).toHaveCount(0)

    await pointsTab(page, kind, entityId)
    const value = email()
    const dialog = await addDialog(page, value)
    const typeSelect = dialog.getByRole('combobox', { name: /^Type\b/ })
    const search = page.waitForResponse((response) => {
      const url = new URL(response.url())
      return url.pathname === contactPath + '/type-options' && url.searchParams.get('entityId') === entityId
        && url.searchParams.get('q') === marker
    })
    await typeSelect.fill(marker)
    const options = await search
    expect(options.ok()).toBe(true)
    expect(contactPointTypeOptionsResponseSchema.parse(await options.json()).items).toContainEqual(expect.objectContaining({ value: type, label: editedLabel }))
    await page.getByRole('option', { name: editedLabel, exact: true }).click()
    const [stored] = await Promise.all([responseFor(page, 'POST'), save(dialog)])
    expect(stored.status()).toBe(201)
    expect(stored.request().postDataJSON().type).toBe(type)
    await expect(rowFor(page, value).getByRole('cell', { name: editedLabel, exact: true })).toBeVisible()

    await page.goto('/backend/config/customers')
    const typeRow = section.getByRole('row').filter({ has: page.getByRole('cell', { name: editedLabel, exact: true }) })
    await typeRow.getByRole('button', { name: 'Open actions' }).click()
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
    const remove = page.getByRole('alertdialog')
    await expect(remove).toContainText(editedLabel)
    const [deleted] = await Promise.all([
      responseFor(page, 'DELETE', dictionaryItemPath), remove.getByRole('button', { name: 'Confirm', exact: true }).click(),
    ])
    expect(deleted.ok()).toBe(true)
    await expect(typeRow).toHaveCount(0)
    await pointsTab(page, kind, entityId)
    await expect(rowFor(page, value).getByRole('cell', { name: type, exact: true })).toBeVisible()
    await rowAction(page, value, 'Edit contact point')
    const point = page.getByRole('dialog', { name: 'Edit contact point' })
    const newValue = email('retired-type')
    await valueField(point).fill(newValue)
    const [updated] = await Promise.all([responseFor(page, 'PUT', contactPath, 'issued'), save(point)])
    expect(updated.request().postDataJSON()).not.toHaveProperty('type')
    expect(updated.ok()).toBe(true)
    await expect(rowFor(page, newValue).getByRole('cell', { name: type, exact: true })).toBeVisible()
  })
}

test('Edit tags and Manage tags exclude contact-type settings even when marked visible', async ({ cp, page, baseURL }) => {
  const org = await cp.organization()
  const scoped = cp.as(cp.superToken, org)
  const entityId = await cp.parent('person', {}, org)
  const reserved = ['person_contact_types', 'company_contact_types', 'contact_points.person_type', 'contact_points.company_type']
  const visible = 'qa-contact-category'
  for (const kind of [...reserved, visible]) {
    const setting = await scoped.call('PATCH', '/api/customers/dictionaries/kind-settings', { kind, visibleInTags: true })
    expect(setting.ok()).toBe(true)
    const id = expectId((await setting.json()).id, 'Kind setting ID')
    cp.defer(() => withClient(db => db.query(
      'delete from customer_dictionary_kind_settings where id = $1 and organization_id = $2 and kind = $3', [id, org, kind],
    )))
  }
  await session(page, baseURL, cp.superToken, org)
  await pointsTab(page, 'person', entityId)
  const requested: string[] = []
  page.on('request', (request) => requested.push(new URL(request.url()).pathname))
  await page.getByRole('button', { name: 'Edit tags', exact: true }).click()
  const tags = page.getByRole('dialog', { name: 'Edit tags' })
  await expect(tags.getByRole('button', { name: /Qa Contact Category/i })).toBeVisible()
  const reservedNames = /(?:person|company) contact types|contact points\.(?:person|company) type/i
  await expect(tags.getByRole('button', { name: reservedNames })).toHaveCount(0)
  await tags.getByRole('button', { name: 'Tag settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Manage tags' })
  await expect(settings.getByText('Qa Contact Category', { exact: true })).toBeVisible()
  await expect(settings.getByText(reservedNames)).toHaveCount(0)
  expect(requested.filter((path) => reserved.some((kind) => path === `/api/customers/dictionaries/${kind}`))).toEqual([])
})
