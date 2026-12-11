import { expect } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { acceptanceEndpoint, accountSnapshot, expectRecordPreserved, invitationEndpoint, invitationSnapshot } from './fixtures/invitationCompany'
import { expectGenericRefusal, fillInvitation, openInvitation, signInStaff, submitInvitation, test } from './fixtures/invitationCompanyBrowser'

export const integrationMeta = { dependsOnModules: ['customers', 'portal', 'customer_accounts'] }

test('a view-only staff actor has no invite action and direct denial preserves all records', async ({ page, request, invitationCompany: fixture }) => {
  const invitationId = await fixture.invite({ personEntityId: fixture.personId, customerEntityId: fixture.companyId })
  const before = await invitationSnapshot(invitationId)
  const accountsBefore = await accountSnapshot(fixture)
  await signInStaff(page, fixture, 2)
  await page.goto(`/backend/customers/people-v2/${fixture.personId}`)
  await page.getByRole('main').getByRole('button', { name: 'More', exact: true }).first().click()
  await page.getByRole('menuitem', { name: 'Portal account', exact: true }).click()
  await expect(page.getByText('Invitation pending', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /Invite to Portal|Send Invitation|Resend invitation|Cancel invitation/ })).toHaveCount(0)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const denied = await apiRequest(request, 'POST', invitationEndpoint, {
      token: fixture.actors[2].token,
      data: { email: fixture.email, personEntityId: fixture.personId, roleIds: [fixture.role.id] },
    })
    expect(denied.status()).toBe(403)
    expectRecordPreserved(await invitationSnapshot(invitationId), before)
    expectRecordPreserved(await accountSnapshot(fixture), accountsBefore)
  }
})

test('an authenticated second editor causes repeated stale refusal, followed by explicit refresh and recovery', async ({ page, request, invitationCompany: fixture }) => {
  await fixture.invite({ personEntityId: fixture.personId, customerEntityId: fixture.companyId })
  await openInvitation(page, fixture)
  await fillInvitation(page, fixture)
  expect((await submitInvitation(page)).status()).toBe(201)
  await drainIntegrationQueue('events')
  const accepted = await accountSnapshot(fixture)
  expect(accepted.users).toHaveLength(1)
  const userId = accepted.users[0].id as string
  const endpoint = `/api/customer_accounts/admin/users/${userId}`
  const initialEdit = await apiRequest(request, 'PUT', endpoint, { token: fixture.token, data: { displayName: `${fixture.personName} versioned` } })
  expect(initialEdit.status()).toBe(200)
  await signInStaff(page, fixture)
  await page.goto(`/backend/customer_accounts/users/${userId}`)
  await page.getByLabel('Display Name', { exact: true }).fill('First editor draft')
  const currentResponse = await apiRequest(request, 'GET', endpoint, { token: fixture.actors[1].token })
  expect(currentResponse.status()).toBe(200)
  const current = await readJsonSafe<Record<string, unknown> & { updatedAt: string }>(currentResponse)
  expect(current?.updatedAt).toBeTruthy()
  const secondWrite = await apiRequest(request, 'PUT', endpoint, {
    token: fixture.actors[1].token,
    headers: buildOptimisticLockHeader(current?.updatedAt),
    data: { displayName: 'Second editor accepted' },
  })
  expect(secondWrite.status()).toBe(200)
  const afterSecondWrite = await accountSnapshot(fixture)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const responsePromise = page.waitForResponse((response) => response.url().includes(endpoint) && response.request().method() === 'PUT')
    await page.getByRole('button', { name: 'Save Changes', exact: true }).click()
    expect((await responsePromise).status()).toBe(409)
    await expect(page.getByText('Record changed', { exact: true })).toBeVisible()
    expectRecordPreserved(await accountSnapshot(fixture), afterSecondWrite)
  }
  const freshResponse = await apiRequest(request, 'GET', endpoint, { token: fixture.token })
  const fresh = await readJsonSafe<Record<string, unknown>>(freshResponse)
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByLabel('Display Name', { exact: true })).toHaveValue('Second editor accepted')
  await page.getByLabel('Display Name', { exact: true }).fill('First editor recovered')
  const recoveredResponse = page.waitForResponse((response) => response.url().includes(endpoint) && response.request().method() === 'PUT')
  await page.getByRole('button', { name: 'Save Changes', exact: true }).click()
  expect((await recoveredResponse).status()).toBe(200)
  const afterResponse = await apiRequest(request, 'GET', endpoint, { token: fixture.token })
  const after = await readJsonSafe<Record<string, unknown>>(afterResponse)
  expect(after?.displayName).toBe('First editor recovered')
  const unchanged = (record: Record<string, unknown> | null) => Object.fromEntries(Object.entries(record ?? {}).filter(([key]) => key !== 'displayName' && key !== 'updatedAt'))
  expectRecordPreserved(unchanged(after), unchanged(fresh))
})

test('missing tokens, local validation, failed transport and retry preserve the invitation', async ({ page, invitationCompany: fixture }) => {
  const invitationId = await fixture.invite({ customerEntityId: fixture.companyId, personEntityId: fixture.personId })
  const before = await invitationSnapshot(invitationId)
  const accountsBefore = await accountSnapshot(fixture)
  await page.goto(`/${fixture.slug}/portal/invite`)
  await expect(page.getByText('Invalid or missing invitation token.', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Accept Invitation', exact: true })).toBeDisabled()
  await openInvitation(page, fixture)
  await fillInvitation(page, fixture)
  await page.getByLabel('Confirm Password', { exact: true }).fill(`${fixture.password}different`)
  await page.getByRole('button', { name: 'Accept Invitation', exact: true }).click()
  await expect(page.getByText('Passwords do not match.', { exact: true })).toBeVisible()
  expectRecordPreserved(await invitationSnapshot(invitationId), before)
  expectRecordPreserved(await accountSnapshot(fixture), accountsBefore)
  await page.getByLabel('Confirm Password', { exact: true }).fill(fixture.password)
  await page.route(`**${acceptanceEndpoint}`, (route) => route.abort('failed'), { times: 1 })
  await page.getByRole('button', { name: 'Accept Invitation', exact: true }).click()
  await expect(page.getByText('Invitation acceptance failed. Please try again.', { exact: true })).toBeVisible()
  expectRecordPreserved(await invitationSnapshot(invitationId), before)
  expectRecordPreserved(await accountSnapshot(fixture), accountsBefore)
  await page.getByLabel('Display Name', { exact: true }).focus()
  await page.keyboard.press('Tab')
  await expect(page.getByLabel('Password', { exact: true })).toBeFocused()
  expect((await submitInvitation(page, 'en', true)).status()).toBe(201)
})

test('loading disables every input and duplicate submission sends only one real acceptance request', async ({ page, invitationCompany: fixture }) => {
  const invitationId = await fixture.invite({ customerEntityId: fixture.companyId, personEntityId: fixture.personId })
  await fixture.staleCompany('kind')
  const before = await invitationSnapshot(invitationId)
  const accountsBefore = await accountSnapshot(fixture)
  await openInvitation(page, fixture)
  await fillInvitation(page, fixture)
  let releaseRequest: () => void = () => undefined
  let markEntered: () => void = () => undefined
  const gate = new Promise<void>((resolve) => { releaseRequest = resolve })
  const entered = new Promise<void>((resolve) => { markEntered = resolve })
  let submissions = 0
  await page.route(`**${acceptanceEndpoint}`, async (route) => {
    submissions += 1
    markEntered()
    await gate
    await route.continue()
  })
  try {
    await page.getByRole('button', { name: 'Accept Invitation', exact: true }).click({ clickCount: 2 })
    await entered
    await expect(page.getByRole('button', { name: 'Accepting invitation…', exact: true })).toBeDisabled()
    await expect(page.getByLabel('Display Name', { exact: true })).toBeDisabled()
    await expect(page.getByLabel('Password', { exact: true })).toBeDisabled()
    await expect(page.getByLabel('Confirm Password', { exact: true })).toBeDisabled()
    await page.keyboard.press('Enter')
    expect(submissions).toBe(1)
    const responsePromise = page.waitForResponse((response) => response.url().includes(acceptanceEndpoint) && response.request().method() === 'POST')
    releaseRequest()
    expect((await responsePromise).status()).toBe(400)
    await expectGenericRefusal(page)
    expectRecordPreserved(await invitationSnapshot(invitationId), before)
    expectRecordPreserved(await accountSnapshot(fixture), accountsBefore)
  } finally {
    releaseRequest()
    if (!page.isClosed()) await page.unroute(`**${acceptanceEndpoint}`)
  }
})
