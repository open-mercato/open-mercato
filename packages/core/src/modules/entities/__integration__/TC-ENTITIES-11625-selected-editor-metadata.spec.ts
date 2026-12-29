import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture, createUserFixture, deleteOrganizationIfExists, deleteUserIfExists, setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext } from '@open-mercato/core/helpers/integration/generalFixtures'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'
import { uniqueEntityId } from './helpers/entitiesApi'

test('selected organization metadata survives a label-only editor save', async ({ request, page, baseURL }) => {
  test.setTimeout(120_000)
  const administrator = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(administrator)
  const entityId = uniqueEntityId('selected_editor_metadata')
  const organizationIds: string[] = []
  const userIds: string[] = []
  const createdIn: string[] = []
  const tokens: string[] = []
  const metadata = [
    { label: 'Home entity metadata', description: 'Home description must survive' },
    { label: 'Selected entity metadata', description: 'Selected description must survive' },
  ]

  try {
    for (const [index, initial] of metadata.entries()) {
      const organizationId = await createOrganizationFixture(request, administrator, {
        name: `Selected editor ${index} ${randomUUID()}`, tenantId,
      })
      organizationIds.push(organizationId)
      const email = `selected-editor-${randomUUID()}@example.test`
      const password = `Test-${randomUUID()}!`
      const userId = await createUserFixture(request, administrator, { email, password, organizationId, roles: [] })
      userIds.push(userId)
      await setUserAclVisibility(request, administrator, { userId, organizations: [organizationId], features: ['entities.*'] })
      const token = await withCredentialIsolatedRequest((isolated) => getAuthToken(isolated, email, password))
      tokens.push(token)
      const created = await apiRequest(request, 'POST', '/api/entities/entities', {
        token, data: { entityId, ...initial, accessRestricted: false },
      })
      expect(created.status()).toBe(200)
      createdIn.push(organizationId)
    }

    const selectedId = organizationIds[1]
    const selectedCookie = { Cookie: `om_selected_org=${selectedId}` }
    await setUserAclVisibility(request, administrator, {
      userId: userIds[0], organizations: [selectedId], features: ['entities.*'],
    })
    const selectedResponse = await apiRequest(request, 'GET', '/api/entities/entities', { token: tokens[0], headers: selectedCookie })
    expect(selectedResponse.status()).toBe(200)
    const selectedBody = await selectedResponse.json() as { items: Array<{ entityId: string; label: string; description: string }> }
    expect(selectedBody.items.find((item) => item.entityId === entityId)).toMatchObject(metadata[1])
    const definitionsResponse = await apiRequest(request, 'GET', `/api/entities/definitions.manage?entityId=${encodeURIComponent(entityId)}`, {
      token: tokens[0], headers: selectedCookie,
    })
    expect(definitionsResponse.status()).toBe(200)

    for (const path of ['/api/entities/entities', `/api/entities/definitions.manage?entityId=${encodeURIComponent(entityId)}`]) {
      const denied = await apiRequest(request, 'GET', path, {
        token: tokens[0], headers: { Cookie: `om_selected_org=${organizationIds[0]}` },
      })
      expect(denied.status()).toBe(403)
    }

    const url = baseURL ?? 'http://localhost:3000'
    await page.context().addCookies([
      { name: 'auth_token', value: tokens[0], url },
      { name: 'om_selected_org', value: selectedId, url },
    ])
    await page.goto(`/backend/entities/user/${encodeURIComponent(entityId)}`)
    const labelInput = page.getByLabel(/^Label(?:\s*\*)?$/)
    await expect(labelInput).toHaveValue(metadata[1].label)
    await expect(page.getByLabel('Description', { exact: true })).toHaveValue(metadata[1].description)
    await fillControlledInput(labelInput, 'Selected label changed')
    const saved = page.waitForResponse((response) => response.url().includes('/api/entities/definitions.batch') && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Save', exact: true }).first().click()
    expect((await saved).status()).toBe(200)

    const inspected = await apiRequest(request, 'GET', '/api/entities/entities', { token: tokens[1] })
    expect(inspected.status()).toBe(200)
    const inspectedBody = await inspected.json() as { items: Array<{ entityId: string; label: string; description: string }> }
    expect(inspectedBody.items.find((item) => item.entityId === entityId)).toMatchObject({
      label: 'Selected label changed', description: metadata[1].description,
    })
    const home = await apiRequest(request, 'GET', '/api/entities/entities', {
      token: administrator, headers: { Cookie: `om_selected_org=${organizationIds[0]}` },
    })
    expect(home.status()).toBe(200)
    const homeBody = await home.json() as { items: Array<{ entityId: string; label: string; description: string }> }
    expect(homeBody.items.find((item) => item.entityId === entityId)).toMatchObject(metadata[0])
  } finally {
    const cleanup = await Promise.allSettled(createdIn.map(async (organizationId) => {
      const removed = await apiRequest(request, 'DELETE', '/api/entities/entities', {
        token: administrator, headers: { Cookie: `om_selected_org=${organizationId}` }, data: { entityId },
      })
      expect(removed.status()).toBe(200)
    }))
    await Promise.all(userIds.map((userId) => deleteUserIfExists(request, administrator, userId)))
    await Promise.all(organizationIds.map((organizationId) => deleteOrganizationIfExists(request, administrator, organizationId)))
    for (const result of cleanup) expect(result.status).toBe('fulfilled')
  }
})
