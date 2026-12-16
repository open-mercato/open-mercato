import { expect, type Page } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { expectConflictBanner, expectConflictBody } from '@open-mercato/core/helpers/integration/optimisticLockUi'
import { readIntegrationEnvFlag } from '@open-mercato/core/helpers/integration/standaloneEnv'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { managerFeatures, test } from './helpers/response-boundary'

export const integrationMeta = { dependsOnModules: ['auth', 'directory'] }

async function openEditor(page: Page, endpoint: { id: string; name: string }) {
  await page.goto(`/backend/webhooks/${endpoint.id}`)
  await expect(page.getByRole('heading', { name: endpoint.name, exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Actions', exact: true }).hover()
  await page.getByRole('menuitem', { name: 'Edit', exact: true }).click()
  await expect(page.getByRole('textbox', { name: 'Name *', exact: true })).toHaveValue(endpoint.name)
}

test('TC-WEBHOOK-019: repeated stale saves keep the other user’s full record and recover after refresh', async ({ request, page, boundary }) => {
  test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'The fixture destination requires private URLs')
  const home = await boundary.organization()
  const destination = await boundary.organization()
  const owner = await boundary.actor(destination, [...managerFeatures, 'webhooks.secrets'])
  const editor = await boundary.actor(home, managerFeatures)
  const endpoint = await boundary.endpoint(owner)
  const original = await boundary.detail(owner, endpoint)
  await boundary.authenticate(page, editor)
  await openEditor(page, endpoint)
  const name = page.getByRole('textbox', { name: 'Name *', exact: true })
  const desiredName = `${endpoint.name} recovered`
  await name.fill(desiredName)

  const path = `/api/webhooks/${endpoint.id}`
  const updated = await apiRequest(request, 'PUT', path, {
    token: owner.token,
    data: { description: 'Saved by the other user' },
    headers: {
      Cookie: `om_selected_org=${destination.organizationId}`,
      [OPTIMISTIC_LOCK_HEADER_NAME]: original.updatedAt,
    },
  })
  expect(updated.status()).toBe(200)
  const concurrent = await boundary.detail(owner, endpoint)
  expect(concurrent.updatedAt).not.toBe(original.updatedAt)
  expect(concurrent).toEqual({ ...original, description: 'Saved by the other user', updatedAt: concurrent.updatedAt })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const refused = page.waitForResponse((response) => (
      response.request().method() === 'PUT' && new URL(response.url()).pathname === path
    ))
    await page.getByRole('button', { name: 'Save', exact: true }).first().click()
    const response = await refused
    const conflict = await expectConflictBody(response)
    expect(conflict).toMatchObject({ expectedUpdatedAt: original.updatedAt, currentUpdatedAt: concurrent.updatedAt })
    expect(response.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(original.updatedAt)
    await expectConflictBanner(page)
    await expect(name).toHaveValue(desiredName)
    expect(await boundary.detail(owner, endpoint)).toEqual(concurrent)
  }

  await page.getByTestId('record-conflict-banner').getByRole('button', { name: 'Refresh', exact: true }).click()
  await expect(page.getByRole('heading', { name: endpoint.name, exact: true })).toBeVisible()
  await openEditor(page, endpoint)
  await expect(page.getByRole('textbox', { name: 'Description', exact: true })).toHaveValue(concurrent.description!)
  await name.fill(desiredName)
  const saved = page.waitForResponse((response) => (
    response.request().method() === 'PUT' && new URL(response.url()).pathname === path
  ))
  await page.getByRole('button', { name: 'Save', exact: true }).first().click()
  const response = await saved
  expect(response.status()).toBe(200)
  expect(response.request().headers()[OPTIMISTIC_LOCK_HEADER_NAME]).toBe(concurrent.updatedAt)
  await expect(page.getByRole('heading', { name: desiredName, exact: true })).toBeVisible()
  await expect(page.getByTestId('record-conflict-banner')).toHaveCount(0)
  const persisted = await boundary.detail(owner, endpoint)
  expect(persisted.updatedAt).not.toBe(concurrent.updatedAt)
  expect(persisted).toEqual({ ...concurrent, name: desiredName, updatedAt: persisted.updatedAt })
})

test('TC-WEBHOOK-019: an in-flight browser save blocks duplicate submission without changing hidden settings', async ({ page, boundary }) => {
  test.skip(!readIntegrationEnvFlag('OM_WEBHOOKS_ALLOW_PRIVATE_URLS'), 'The fixture destination requires private URLs')
  const scope = await boundary.organization()
  const owner = await boundary.actor(scope, [...managerFeatures, 'webhooks.secrets'])
  const manager = await boundary.actor(scope, managerFeatures)
  const endpoint = await boundary.endpoint(owner)
  const original = await boundary.detail(owner, endpoint)
  const description = 'Saved once while destination and credentials stay hidden'
  const path = `/api/webhooks/${endpoint.id}`
  let writeCount = 0
  let releaseWrite: () => void = () => {}
  let observeWrite: () => void = () => {}
  const pendingWrite = new Promise<void>((resolve) => { releaseWrite = resolve })
  const observedWrite = new Promise<void>((resolve) => { observeWrite = resolve })
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() === 'PUT') {
      writeCount += 1
      observeWrite()
      await pendingWrite
    }
    await route.continue()
  })
  try {
    await boundary.authenticate(page, manager)
    await openEditor(page, endpoint)
    const descriptionField = page.getByRole('textbox', { name: 'Description', exact: true })
    const editorForm = page.locator('form').filter({ has: descriptionField })
    await descriptionField.fill(description)
    const saved = page.waitForResponse((response) => (
      response.request().method() === 'PUT' && new URL(response.url()).pathname === path
    ))
    await page.getByRole('button', { name: 'Save', exact: true }).first().click()
    await observedWrite
    const pendingSubmitButtons = page.getByRole('button', { name: 'Saving…', exact: true })
    await expect(pendingSubmitButtons).toHaveCount(2)
    await expect(pendingSubmitButtons.nth(0)).toBeDisabled()
    await expect(pendingSubmitButtons.nth(1)).toBeDisabled()
    const duplicateSubmitDispatched = await editorForm.evaluate((element) => {
      if (!(element instanceof HTMLFormElement)) throw new Error('[internal] Webhook editor form missing')
      let dispatched = false
      element.addEventListener('submit', () => { dispatched = true }, { once: true })
      element.requestSubmit()
      return dispatched
    })
    expect(duplicateSubmitDispatched).toBe(true)
    expect(writeCount).toBe(1)
    releaseWrite()
    expect((await saved).status()).toBe(200)
    await expect(page.getByRole('heading', { name: endpoint.name, exact: true })).toBeVisible()
    const persisted = await boundary.detail(owner, endpoint)
    expect(persisted).toEqual({ ...original, description, updatedAt: persisted.updatedAt })
    expect(persisted.updatedAt).not.toBe(original.updatedAt)
    expect(writeCount).toBe(1)
  } finally {
    releaseWrite()
  }
})
