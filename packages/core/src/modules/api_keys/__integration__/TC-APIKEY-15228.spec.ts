import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import { createApiKeyFixture } from '@open-mercato/core/helpers/integration/apiKeysFixtures'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['ai_assistant', 'audit_logs'] }

type AuditEntry = {
  commandId: string
  resourceId: string | null
  snapshotBefore: Record<string, unknown> | null
  snapshotAfter: Record<string, unknown> | null
}

async function readStatusWithKey(secret: string): Promise<number> {
  return withCredentialIsolatedRequest(async (keyRequest) => {
    const call = () => keyRequest.get('/api/api_keys/keys', { headers: { 'x-api-key': secret } })
    let response = await call()
    for (let attempt = 0; response.status() === 429 && attempt < 4; attempt++) {
      const retryAfter = Number(response.headers()['retry-after'])
      expect(retryAfter, 'Capacity overload must include retry guidance').toBeGreaterThan(0)
      await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000))
      response = await call()
    }
    return response.status()
  })
}

async function readKeyAuditEntries(
  request: APIRequestContext,
  token: string,
  organizationId: string,
  keyId: string,
): Promise<AuditEntry[]> {
  const query = new URLSearchParams({ organizationId, resourceKind: 'api_keys.key', resourceId: keyId })
  const response = await apiRequest(request, 'GET', `/api/audit_logs/audit-logs/actions?${query}`, { token })
  expect(response.status(), 'The action log should be readable').toBe(200)
  const items = (await readJsonSafe<{ items?: AuditEntry[] }>(response))?.items ?? []
  return items.filter((item) => item.resourceId === keyId)
}

/**
 * TC-APIKEY-15228: Keys that act as a user end with that user's password
 *
 * A personal AI/MCP key acts as its owner, so changing the owner's password revokes it.
 * An organization key the same person issued is an integration credential and keeps working.
 * Creating and revoking a key leaves action log rows that describe it without its secret.
 */
test.describe('TC-APIKEY-15228: a password change revokes the keys that act as the user', () => {
  test('revokes the personal key, keeps the organization key and records both steps', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(superadminToken)
    const stamp = randomUUID()
    const email = `qa-apikey-15228-${stamp}@example.com`
    const password = `Qa!${randomUUID()}1`
    const keyIds: string[] = []
    let organizationId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null

    try {
      organizationId = await createOrganizationFixture(request, superadminToken, { name: `QA APIKEY-15228 ${stamp}`, tenantId })
      roleId = await createRoleFixture(request, superadminToken, { name: `qa-apikey-15228-${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['api_keys.create', 'api_keys.view'],
        organizations: null,
      })
      userId = await createUserFixture(request, superadminToken, { email, password, organizationId, roles: [roleId] })
      const userToken = await getAuthToken(request, email, password)

      const personalResponse = await apiRequest(request, 'POST', '/api/ai_assistant/mcp-key', {
        token: userToken,
        data: { name: `QA APIKEY-15228 personal ${stamp}` },
      })
      expect(personalResponse.status(), 'The personal key should be created').toBe(200)
      const personalBody = await readJsonSafe<{ id?: string; secret?: string; keyPrefix?: string }>(personalResponse)
      const personalKeyId = expectId(personalBody?.id, 'Personal key id')
      keyIds.push(personalKeyId)
      const personalSecret = expectId(personalBody?.secret, 'Personal key secret')

      const organizationKey = await createApiKeyFixture(request, userToken, `QA APIKEY-15228 organization ${stamp}`, [roleId])
      keyIds.push(organizationKey.id)

      expect(await readStatusWithKey(personalSecret), 'The personal key should authenticate').toBe(200)
      expect(await readStatusWithKey(organizationKey.secret), 'The organization key should authenticate').toBe(200)

      const created = await readKeyAuditEntries(request, superadminToken, organizationId, personalKeyId)
      expect(created.map((entry) => entry.commandId)).toEqual(['api_keys.personal_keys.create'])
      expect(created[0].snapshotAfter).toMatchObject({
        id: personalKeyId,
        name: `QA APIKEY-15228 personal ${stamp}`,
        keyPrefix: personalBody?.keyPrefix,
        organizationId,
      })
      expect(JSON.stringify(created)).not.toContain(personalSecret)

      const passwordChange = await apiRequest(request, 'PUT', '/api/auth/users', {
        token: superadminToken,
        data: { id: userId, password: `Qa!${randomUUID()}2` },
      })
      expect(passwordChange.status(), 'The password should be changed').toBe(200)

      expect(await readStatusWithKey(personalSecret), 'The personal key should be revoked').toBe(401)
      expect(await readStatusWithKey(organizationKey.secret), 'The organization key should keep working').toBe(200)

      const afterChange = await readKeyAuditEntries(request, superadminToken, organizationId, personalKeyId)
      const revocation = afterChange.filter((entry) => entry.commandId === 'api_keys.keys.delete')
      expect(revocation).toHaveLength(1)
      expect(revocation[0].snapshotBefore).toMatchObject({ id: personalKeyId, keyPrefix: personalBody?.keyPrefix })
      expect(JSON.stringify(afterChange)).not.toContain(personalSecret)

      const organizationKeyEntries = await readKeyAuditEntries(request, superadminToken, organizationId, organizationKey.id)
      expect(organizationKeyEntries.map((entry) => entry.commandId)).toEqual(['api_keys.keys.create'])
      expect(JSON.stringify(organizationKeyEntries)).not.toContain(organizationKey.secret)
    } finally {
      for (const keyId of keyIds) {
        await apiRequestWithSelectedOrg(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
          token: superadminToken,
          selectedOrgId: organizationId ?? '',
        }).catch(() => undefined)
      }
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, organizationId)
    }
  })
})
