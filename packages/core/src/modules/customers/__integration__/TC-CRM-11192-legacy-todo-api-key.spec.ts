import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { createApiKeyFixture } from '@open-mercato/core/helpers/integration/apiKeysFixtures'
import { createRoleFixture, deleteRoleIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'auth', 'api_keys'] }

test('TC-CRM-11192: an API key with the legacy customer grant reads todos and is denied on interactions', async ({ request }) => {
  const token = await getAuthToken(request, 'admin')
  const { tenantId, organizationId } = getTokenContext(token)
  const stamp = randomUUID()
  let roleId: string | null = null
  let keyId: string | null = null
  let personId: string | null = null
  let todoId: string | null = null

  try {
    roleId = await createRoleFixture(request, token, { name: `legacy-todo-reader-${stamp}`, tenantId })
    await setRoleAclFeatures(request, token, { roleId, features: ['customers.view'], organizations: [organizationId] })
    const key = await createApiKeyFixture(request, token, `Legacy todos ${stamp}`, [roleId])
    keyId = key.id

    personId = await createPersonFixture(request, token, {
      firstName: 'Legacy',
      lastName: `Todos ${stamp}`,
      displayName: `Legacy todos ${stamp}`,
    })
    const created = await apiRequest(request, 'POST', '/api/customers/todos', {
      token,
      data: { entityId: personId, title: `Adapter task ${stamp}` },
    })
    expect(created.status()).toBe(201)
    todoId = expectId((await readJsonSafe<{ todoId: string }>(created))?.todoId, 'The fixture should have a todo id')

    await withCredentialIsolatedRequest(async (keyRequest) => {
      const headers = { 'x-api-key': key.secret }
      const todos = await retryApiKeyVerification(() => keyRequest.get(`/api/customers/todos?entityId=${personId}`, { headers }))
      expect(todos.status()).toBe(200)
      const body = await readJsonSafe<{ items: Array<{ todoId: string }> }>(todos)
      expect(body?.items).toContainEqual(expect.objectContaining({ todoId }))

      const interactions = await retryApiKeyVerification(() => keyRequest.get(`/api/customers/interactions?entityId=${personId}`, { headers }))
      expect(interactions.status()).toBe(403)
    })
  } finally {
    await deleteEntityIfExists(request, token, '/api/api_keys/keys', keyId)
    await deleteRoleIfExists(request, token, roleId)
    await deleteEntityIfExists(request, token, '/api/customers/interactions', todoId)
    await deleteEntityIfExists(request, token, '/api/customers/people', personId)
  }
})
