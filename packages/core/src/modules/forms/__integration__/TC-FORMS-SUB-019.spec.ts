import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  deleteRoleIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  createAnonymousRunFixture,
  deleteDistributionIfExists,
  deleteFormIfExists,
  readAccessAudit,
} from '@open-mercato/core/helpers/integration/formsFixtures'

/**
 * TC-FORMS-SUB-019: staff reads made with an API key are stored in the access
 * audit under the key id (`accessed_by` is a uuid column), and a key cannot
 * reach what its role does not grant.
 */
test.describe('TC-FORMS-SUB-019: access audit for API-key reads', () => {
  test('records the key id for detail and revision reads and denies export outside the key scope', async ({ request }) => {
    test.setTimeout(150_000)

    const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`
    let adminToken: string | null = null
    let formId: string | null = null
    let distributionId: string | null = null
    let roleId: string | null = null
    let keyId: string | null = null

    try {
      adminToken = await getAuthToken(request, 'admin')
      const token = adminToken
      const { tenantId, organizationId } = getTokenContext(token)

      roleId = await createRoleFixture(request, token, { name: `qa-forms-sub-019-${stamp}`, tenantId })
      await setRoleAclFeatures(request, token, { roleId, features: ['forms.view'] })
      const created = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token,
        data: { name: `QA SUB019 ${stamp}`, organizationId, roles: [roleId] },
      })
      expect(created.status(), 'the scoped API key should be created').toBe(201)
      const createdBody = await readJsonSafe<{ id?: string; secret?: string }>(created)
      keyId = expectId(createdBody?.id, 'API key id')
      const secret = expectId(createdBody?.secret, 'API key secret')

      await withCredentialIsolatedRequest(async (anonymous) => {
        const run = await createAnonymousRunFixture(request, anonymous, token)
        formId = run.formId
        distributionId = run.distributionId
        const base = `/api/forms/submissions/${run.submissionId}`
        const headers = { 'x-api-key': secret }
        const before = await readAccessAudit(request, token, run.submissionId)

        const detail = await anonymous.get(base, { headers })
        expect(detail.status(), 'the key may read the detail').toBe(200)
        const revisions = await anonymous.get(`${base}/revisions`, { headers })
        expect(revisions.status(), 'the key may read the revision history').toBe(200)
        const denied = await anonymous.get(`${base}/export`, { headers })
        expect(denied.status(), 'export is outside the key scope').toBe(403)

        const after = await readAccessAudit(request, token, run.submissionId)
        expect(after.length, 'one row per allowed read, none for the denied one').toBe(before.length + 2)
        expect(after.filter((row) => row.accessedBy === keyId), 'both rows name the key').toHaveLength(2)
      })
    } finally {
      if (keyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, {
          token: adminToken as string,
        }).catch(() => undefined)
      }
      await deleteRoleIfExists(request, adminToken, roleId)
      await deleteDistributionIfExists(request, adminToken, distributionId)
      await deleteFormIfExists(request, adminToken, formId)
    }
  })
})
