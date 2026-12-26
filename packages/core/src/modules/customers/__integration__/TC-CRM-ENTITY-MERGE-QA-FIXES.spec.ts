import { randomUUID } from 'node:crypto'
import { expect, test as base, type Locator, type Page, type Response } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'
import {
  createCustomerUserFixture,
  deleteCustomerUserFixture,
  portalLogin,
  type CustomerUserFixture,
} from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { cleanupOwned, createCompany, createPerson, type MergeKind, type MergePreview, type OwnedRecord } from './helpers/entityMerge'

export const integrationMeta = { dependsOnModules: ['customers', 'customer_accounts', 'auth'] }

const peoplePath = '/api/customers/people'
const usersPath = '/api/customer_accounts/admin/users'
const portalTransferCode = 'customer_accounts.portal_transfer'
const portalBlockerCode = 'customer_accounts.both_linked'
const transferLabel = 'Transfer the portal accounts and pending invitations to the surviving record.'
const portalBlockerLabel = 'Both records have portal accounts or pending invitations. Resolve these links before merging.'
const hierarchyBlockerLabel = 'The source company is a higher-level parent of the survivor. Change the company hierarchy first, then merge.'
const requirementsHint = 'Resolve blockers and accept every required choice before merging.'
const priceConflict = /review and accept the current price groups again/i

type Preview = MergePreview & { survivorId: string }
type MergeFixtures = {
  token: string
  person: (label: string) => Promise<string>
  company: (label: string, extra?: Record<string, unknown>) => Promise<string>
  portalUser: (personEntityId: string) => Promise<CustomerUserFixture>
}

const test = base.extend<{ mergeFixtures: MergeFixtures }>({
  mergeFixtures: async ({ request }, provideFixtures) => {
    const token = await getAuthToken(request, 'admin')
    const stamp = randomUUID().slice(0, 8)
    const owned: OwnedRecord[] = []
    const portalUserIds: string[] = []
    try {
      await provideFixtures({
        token,
        person: (label) => createPerson(request, token, stamp, label, owned),
        company: (label, extra) => createCompany(request, token, stamp, label, owned, extra),
        portalUser: async (personEntityId) => {
          const user = await createCustomerUserFixture(request, token)
          portalUserIds.push(user.id)
          const response = await apiRequest(request, 'PUT', `${usersPath}/${user.id}`, {
            token,
            data: { personEntityId },
          })
          expect(response.status(), await response.text()).toBe(200)
          return user
        },
      })
    } finally {
      for (const id of portalUserIds) await deleteCustomerUserFixture(request, token, id)
      await cleanupOwned(request, token, owned)
    }
  },
})

function waitForPreview(page: Page, kind: MergeKind, leftId: string, rightId: string, survivorId: string) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'GET'
      && url.pathname === `/api/customers/${kind}/merge`
      && url.searchParams.get('left') === leftId
      && url.searchParams.get('right') === rightId
      && url.searchParams.get('survivorId') === survivorId
  })
}

async function parsePreview(response: Response, survivorId: string): Promise<Preview> {
  expect(response.status(), await response.text()).toBe(200)
  const preview: Preview = await response.json()
  expect(preview.survivorId).toBe(survivorId)
  return preview
}

async function openMerge(page: Page, token: string, kind: MergeKind, leftId: string, rightId: string) {
  await setAuthSessionCookies(page, token, { locale: 'en' })
  const [response] = await Promise.all([
    waitForPreview(page, kind, leftId, rightId, leftId),
    page.goto(`/backend/customers/${kind}/merge?left=${leftId}&right=${rightId}`),
  ])
  return parsePreview(response, leftId)
}

async function keepRight(page: Page, kind: MergeKind, leftId: string, rightId: string) {
  const [response] = await Promise.all([
    waitForPreview(page, kind, leftId, rightId, rightId),
    page.getByRole('radiogroup', { name: 'Record to keep' })
      .getByRole('radio', { name: 'Keep Right record' }).click(),
  ])
  return parsePreview(response, rightId)
}

function mergeButton(page: Page, kind: MergeKind) {
  return page.getByRole('button', { name: `Merge ${kind}`, exact: true })
}

async function submitMerge(page: Page, kind: MergeKind) {
  await mergeButton(page, kind).click()
  const dialog = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: 'Merge these records?' })
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => candidate.request().method() === 'POST'
      && new URL(candidate.url()).pathname === `/api/customers/${kind}/merge`),
    dialog.getByRole('button', { name: 'Merge records' }).click(),
  ])
  return response
}

async function expectInlineError(input: Locator, message: string) {
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  await expect(input).toHaveAttribute('aria-describedby', /\S/)
  await expect(input).toHaveAccessibleDescription(message)
  await expect(input).toBeFocused()
}

test('#12461 / #12464: keeping the right person requires confirmation before transferring the left portal user', async ({ page, request, mergeFixtures }) => {
  const { token, person, portalUser } = mergeFixtures
  const leftId = await person('Left')
  const rightId = await person('Right')
  const portalUserFixture = await portalUser(leftId)
  const { tenantId } = getTokenContext(token)
  const loginInput = { email: portalUserFixture.email, password: portalUserFixture.password, tenantId }
  await portalLogin(request, loginInput)
  const initial = await openMerge(page, token, 'people', leftId, rightId)
  expect(initial.preflight.confirmations).toHaveLength(0)
  const submit = mergeButton(page, 'people')
  await expect(submit).toBeEnabled()

  const directional = await keepRight(page, 'people', leftId, rightId)
  expect(directional.preflight.confirmations.map(({ code }) => code)).toContain(portalTransferCode)
  const requirements = page.locator('#entity-merge-requirements')
  const confirmation = requirements.getByRole('checkbox', { name: transferLabel })
  await expect(confirmation).toBeVisible()
  await expect(confirmation).not.toBeChecked()
  await expect(submit).toBeDisabled()
  await expect(submit).toHaveAttribute('aria-describedby', 'entity-merge-requirements')
  await expect(submit).toHaveAccessibleDescription(transferLabel)

  await confirmation.check()
  await expect(submit).toBeEnabled()
  await expect(submit).not.toHaveAttribute('aria-describedby')
  const merged = await submitMerge(page, 'people')
  expect(merged.status(), await merged.text()).toBe(200)
  await expect(page).toHaveURL(new RegExp(`/backend/customers/people-v2/${rightId}$`))
  const user = await apiRequest(request, 'GET', `${usersPath}/${portalUserFixture.id}`, { token })
  expect(user.status(), await user.text()).toBe(200)
  expect(await user.json()).toMatchObject({ id: portalUserFixture.id, personEntityId: rightId, isActive: true })
  await portalLogin(request, loginInput)
})

test('#12461: keeping the grandparent clears the hierarchy cycle blocker', async ({ page, mergeFixtures }) => {
  const { token, company } = mergeFixtures
  const grandparentId = await company('Grandparent')
  const parentId = await company('Parent', { parentCompanyId: grandparentId })
  const childId = await company('Child', { parentCompanyId: parentId })
  const initial = await openMerge(page, token, 'companies', childId, grandparentId)
  expect(initial.preflight.blockers.map(({ code }) => code)).toContain('hierarchy_cycle')
  const blocker = page.getByRole('alert').filter({ hasText: hierarchyBlockerLabel })
  await expect(blocker).toBeVisible()
  const submit = mergeButton(page, 'companies')
  await expect(submit).toBeDisabled()

  const directional = await keepRight(page, 'companies', childId, grandparentId)
  expect(directional.preflight.blockers).toHaveLength(0)
  await expect(blocker).toHaveCount(0)
  await expect(submit).toBeEnabled()
  const merged = await submitMerge(page, 'companies')
  expect(merged.status(), await merged.text()).toBe(200)
  await expect(page).toHaveURL(new RegExp(`/backend/customers/companies-v2/${grandparentId}$`))
})

test('#12461: preflight rejects a survivor outside the pair', async ({ request, mergeFixtures }) => {
  const { token, person } = mergeFixtures
  const leftId = await person('Left')
  const rightId = await person('Right')
  const unrelatedId = await person('Unrelated')
  const response = await apiRequest(request, 'GET', `${peoplePath}/merge?left=${leftId}&right=${rightId}&survivorId=${unrelatedId}`, { token })
  expect(response.status(), await response.text()).toBe(400)
})

test('#12462: a stale record shows the record conflict and Refresh reloads its version', async ({ page, request, mergeFixtures }) => {
  const { token, person } = mergeFixtures
  const leftId = await person('Left')
  const rightId = await person('Right')
  const initial = await openMerge(page, token, 'people', leftId, rightId)
  await expect(mergeButton(page, 'people')).toBeEnabled()
  const edit = await apiRequest(request, 'PUT', peoplePath, {
    token,
    data: { id: leftId, displayName: 'Updated merge survivor' },
    headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: initial.left.updatedAt },
  })
  expect(edit.status(), await edit.text()).toBe(200)
  const { updatedAt } = await edit.json()
  expect(updatedAt).toEqual(expect.any(String))
  expect(updatedAt).not.toBe(initial.left.updatedAt)

  const rejected = await submitMerge(page, 'people')
  expect(rejected.status(), await rejected.text()).toBe(409)
  expect(await rejected.json()).toMatchObject({ code: 'optimistic_lock_conflict' })
  const conflict = page.getByTestId('record-conflict-banner')
  await expect(conflict).toContainText('This record was modified by someone else.')
  await expect(page.getByText(priceConflict)).toHaveCount(0)

  const [response] = await Promise.all([
    waitForPreview(page, 'people', leftId, rightId, leftId),
    conflict.getByRole('button', { name: 'Refresh', exact: true }).click(),
  ])
  const refreshed = await parsePreview(response, leftId)
  expect(refreshed.left.updatedAt).toBe(updatedAt)
  expect(refreshed.right.updatedAt).toBe(initial.right.updatedAt)
  await expect(conflict).toHaveCount(0)
  const merged = await submitMerge(page, 'people')
  expect(merged.request().postDataJSON()).toMatchObject({
    survivorUpdatedAt: updatedAt,
    sourceUpdatedAt: refreshed.right.updatedAt,
  })
  expect(merged.status(), await merged.text()).toBe(200)
})

test('#12462: a live portal blocker explains the 409 and appears in refreshed preflight', async ({ page, mergeFixtures }) => {
  const { token, person, portalUser } = mergeFixtures
  const leftId = await person('Left')
  const rightId = await person('Right')
  const initial = await openMerge(page, token, 'people', leftId, rightId)
  expect(initial.preflight.blockers).toHaveLength(0)
  const submit = mergeButton(page, 'people')
  await expect(submit).toBeEnabled()
  await portalUser(leftId)
  await portalUser(rightId)

  const [rejected, response] = await Promise.all([
    submitMerge(page, 'people'),
    waitForPreview(page, 'people', leftId, rightId, leftId),
  ])
  expect(rejected.status(), await rejected.text()).toBe(409)
  expect(await rejected.json()).toMatchObject({
    code: 'merge_blocked',
    blockers: expect.arrayContaining([expect.objectContaining({ code: portalBlockerCode })]),
  })
  const refreshed = await parsePreview(response, leftId)
  expect(refreshed.preflight.blockers.map(({ code }) => code)).toContain(portalBlockerCode)
  const requirements = page.locator('#entity-merge-requirements')
  await expect(requirements.getByRole('alert')).toHaveText(portalBlockerLabel)
  await expect(page.getByText(priceConflict)).toHaveCount(0)
  await expect(submit).toBeDisabled()
})

test('#12463: identical people show an empty state and no unmet-requirements hint', async ({ page, mergeFixtures }) => {
  const { token, person } = mergeFixtures
  const leftId = await person('Identical')
  const rightId = await person('Identical')
  const preview = await openMerge(page, token, 'people', leftId, rightId)
  expect(preview.preflight).toMatchObject({ blockers: [], confirmations: [], choices: [] })
  const differences = page.getByRole('checkbox', { name: 'Show differences only' })
  const emptyState = page.getByText('Both records have identical field values.', { exact: true })
  const displayName = page.getByRole('radiogroup', { name: 'Display name', exact: true })
  await expect(differences).toBeChecked()
  await expect(emptyState).toBeVisible()
  await expect(displayName).toHaveCount(0)
  await expect(page.getByText(requirementsHint, { exact: true })).toHaveCount(0)

  await differences.uncheck()
  await expect(displayName).toBeVisible()
  await expect(emptyState).toHaveCount(0)
})

test('#12466: an empty custom display name exposes its error and receives focus', async ({ page, mergeFixtures }) => {
  const { token, person } = mergeFixtures
  const leftId = await person('Left')
  const rightId = await person('Right')
  await openMerge(page, token, 'people', leftId, rightId)
  await page.getByRole('radio', { name: 'Display name: custom value' }).click()
  const input = page.getByRole('textbox', { name: 'Display name' })
  await expect(input).toHaveAttribute('aria-required', 'true')
  await input.fill('')
  await mergeButton(page, 'people').click()
  await expect(page.getByText('This field is required', { exact: true })).toBeVisible()
  await expectInlineError(input, 'This field is required')
})

test('#12466: an invalid custom primary email exposes its error and receives focus', async ({ page, mergeFixtures }) => {
  const { token, company } = mergeFixtures
  const leftId = await company('Left', { primaryEmail: `left-${randomUUID()}@example.com` })
  const rightId = await company('Right', { primaryEmail: `right-${randomUUID()}@example.com` })
  await openMerge(page, token, 'companies', leftId, rightId)
  await page.getByRole('radio', { name: 'Primary email: custom value' }).click()
  const input = page.getByRole('textbox', { name: 'Primary email' })
  await input.fill('not-an-email')
  await mergeButton(page, 'companies').click()
  const message = 'Enter a valid email address (e.g. name@example.com)'
  await expect(page.getByText(message, { exact: true })).toBeVisible()
  await expectInlineError(input, message)
})
