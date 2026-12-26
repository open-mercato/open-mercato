import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { deleteGeneralEntityIfExists, expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser, type ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['eudr', 'customers'] }

type CreatedRecord = { path: string; id: string }

async function createRecord(
  request: APIRequestContext,
  token: string,
  path: string,
  data: Record<string, unknown>,
  created: CreatedRecord[],
): Promise<string> {
  const response = await apiRequest(request, 'POST', path, { token, data })
  expect(response.status(), path).toBe(201)
  const body = await readJsonSafe<{ id?: string; entityId?: string }>(response)
  const id = expectId(body?.id ?? body?.entityId, path)
  created.unshift({ path, id })
  return id
}

async function expectListGating(page: Page, listPath: string, recordName: string, recordId: string, canManage: boolean) {
  const chromeResponse = page.waitForResponse((candidate) => candidate.url().includes('/api/auth/admin/nav') && candidate.request().method() === 'GET')
  await page.goto(`${listPath}?search=${encodeURIComponent(recordName)}`)
  expect((await chromeResponse).ok()).toBe(true)
  const recordText = page.getByText(recordName, { exact: true }).first()
  await expect(recordText).toBeVisible()
  const createLink = page.locator(`a[href="${listPath}/create"]`)
  const recordLink = page.locator(`a[href="${listPath}/${recordId}"]`)
  if (canManage) {
    await expect(createLink.first()).toBeVisible()
    await expect(recordLink.first()).toBeVisible()
    return
  }
  await expect(createLink).toHaveCount(0)
  await expect(recordLink).toHaveCount(0)
}

test('TC-EUDR-026 statement and plot lists hide manage-only links from view-only users', async ({ browser, request }) => {
  test.setTimeout(120_000)
  const adminToken = await getAuthToken(request, 'admin')
  const stamp = randomUUID().slice(0, 8)
  const created: CreatedRecord[] = []
  const actors: ScopedActor[] = []
  try {
    const statementTitle = `TC-EUDR-026 Statement ${stamp}`
    const statementId = await createRecord(request, adminToken, '/api/eudr/statements', {
      title: statementTitle, commodity: 'cocoa', quantityKg: 1,
    }, created)
    const supplierId = await createRecord(request, adminToken, '/api/customers/companies', {
      displayName: `TC-EUDR-026 Supplier ${stamp}`,
    }, created)
    const plotName = `TC-EUDR-026 Plot ${stamp}`
    const plotId = await createRecord(request, adminToken, '/api/eudr/plots', {
      name: plotName,
      supplierEntityId: supplierId,
      commodity: 'cocoa',
      originCountry: 'CI',
      plotType: 'polygon',
      geometry: {
        type: 'Polygon',
        coordinates: [[
          [-3.9921644, 5.1189651],
          [-3.9831442, 5.1189651],
          [-3.9831442, 5.1279483],
          [-3.9921644, 5.1279483],
          [-3.9921644, 5.1189651],
        ]],
      },
    }, created)

    const cases = [
      { label: 'eudr-viewer', features: ['eudr.statements.view', 'eudr.plots.view'], canManage: false },
      { label: 'eudr-manager', features: ['eudr.statements.manage', 'eudr.plots.manage', 'eudr.statements.view', 'eudr.plots.view'], canManage: true },
    ]
    for (const actorCase of cases) {
      const actor = await createMinimalRoleUser(request, { label: actorCase.label, features: actorCase.features })
      actors.push(actor)
      const context = await browser.newContext()
      try {
        const page = await context.newPage()
        await actor.openSession(page, { locale: 'en' })
        await expectListGating(page, '/backend/eudr/statements', statementTitle, statementId, actorCase.canManage)
        await expectListGating(page, '/backend/eudr/plots', plotName, plotId, actorCase.canManage)
      } finally {
        await context.close()
      }
    }
  } finally {
    for (const actor of actors) await actor.cleanup()
    for (const { path, id } of created) await deleteGeneralEntityIfExists(request, adminToken, path, id)
  }
})
