import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import {
  apiRequest,
  getAuthToken,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { createRoleFixture, deleteRoleIfExists, setRoleAclFeatures } from '@open-mercato/core/helpers/integration/authFixtures'
import { createCompanyFixture, createPersonFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'api_keys'] }

/**
 * TC-CRM-12013: `POST /api/customers/labels/assign` and `/unassign` check the kind-specific manage
 * feature against the API key's own roles, not against the user who created the key.
 */

const MANAGE_FEATURES = ['customers.people.manage', 'customers.companies.manage']

type LabelAssignmentRow = { id: string; user_id: string; label_id: string }

async function labelAssignmentsFor(entityId: string): Promise<LabelAssignmentRow[]> {
  return withClient(async (client) => {
    const result = await client.query<LabelAssignmentRow>(
      'select id, user_id, label_id from customer_label_assignments where entity_id = $1 order by id',
      [entityId],
    )
    return result.rows
  })
}

async function deleteLabel(labelId: string | null): Promise<void> {
  if (!labelId) return
  await withClient(async (client) => {
    await client.query('delete from customer_label_assignments where label_id = $1', [labelId])
    await client.query('delete from customer_labels where id = $1', [labelId])
  })
}

function postWithApiKey(
  keyRequest: APIRequestContext,
  secret: string,
  path: string,
  data: Record<string, unknown>,
): Promise<APIResponse> {
  return retryApiKeyVerification(() => keyRequest.post(path, { headers: { 'x-api-key': secret }, data }))
}

test.describe('TC-CRM-12013: label assignment checks the API key, not its creator', () => {
  test('a key without the manage features gets 403 on assign and unassign while its creator holds them', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const { tenantId, organizationId } = getTokenContext(adminToken)
    const stamp = randomUUID()
    let roleId: string | null = null
    let keyId: string | null = null
    let personId: string | null = null
    let companyId: string | null = null
    let labelId: string | null = null

    try {
      const creatorCheck = await apiRequest(request, 'POST', '/api/auth/feature-check', {
        token: adminToken,
        data: { features: MANAGE_FEATURES },
      })
      expect(creatorCheck.status()).toBe(200)
      expect(await readJsonSafe(creatorCheck), 'the key creator holds both manage features').toMatchObject({ ok: true })

      roleId = await createRoleFixture(request, adminToken, { name: `qa-crm-12013-${stamp}`, tenantId })
      await setRoleAclFeatures(request, adminToken, {
        roleId,
        features: ['customers.people.view', 'customers.companies.view'],
        organizations: null,
      })
      const createdKey = await apiRequest(request, 'POST', '/api/api_keys/keys', {
        token: adminToken,
        data: { name: `QA CRM-12013 ${stamp}`, organizationId, roles: [roleId] },
      })
      expect(createdKey.status(), 'API key fixture').toBe(201)
      const createdKeyBody = await readJsonSafe<{ id?: string; secret?: string }>(createdKey)
      const createdKeyId = expectId(createdKeyBody?.id, 'API key id')
      keyId = createdKeyId
      const secret = expectId(createdKeyBody?.secret, 'API key secret')

      const person = await createPersonFixture(request, adminToken, {
        firstName: 'QA',
        lastName: `CRM-12013 ${stamp}`,
        displayName: `QA CRM-12013 ${stamp}`,
      })
      personId = person
      const company = await createCompanyFixture(request, adminToken, `QA CRM-12013 Co ${stamp}`)
      companyId = company

      const createdLabel = await apiRequest(request, 'POST', '/api/customers/labels', {
        token: adminToken,
        data: { label: `QA CRM-12013 ${stamp}` },
      })
      expect(createdLabel.status(), 'label fixture').toBe(201)
      const label = expectId((await readJsonSafe<{ id?: string }>(createdLabel))?.id, 'label id')
      labelId = label

      const staffAssign = await apiRequest(request, 'POST', '/api/customers/labels/assign', {
        token: adminToken,
        data: { labelId: label, entityId: person },
      })
      expect(staffAssign.status(), 'a staff session holding the feature still assigns').toBe(201)
      const personAssignments = await labelAssignmentsFor(person)
      expect(personAssignments).toHaveLength(1)

      await withCredentialIsolatedRequest(async (keyRequest) => {
        const keyCheck = await retryApiKeyVerification(() => keyRequest.post('/api/auth/feature-check', {
          headers: { 'x-api-key': secret },
          data: { features: MANAGE_FEATURES },
        }))
        expect(keyCheck.status()).toBe(200)
        expect(await readJsonSafe(keyCheck), 'the key itself lacks both manage features').toMatchObject({
          ok: false,
          userId: `api_key:${createdKeyId}`,
          granted: [],
        })

        const attempts = [
          { path: '/api/customers/labels/assign', entityId: person, kind: 'person' },
          { path: '/api/customers/labels/assign', entityId: company, kind: 'company' },
          { path: '/api/customers/labels/unassign', entityId: person, kind: 'person' },
          { path: '/api/customers/labels/unassign', entityId: company, kind: 'company' },
        ]
        for (const attempt of attempts) {
          const response = await postWithApiKey(keyRequest, secret, attempt.path, {
            labelId: label,
            entityId: attempt.entityId,
            organizationId,
          })
          expect(response.status(), `${attempt.path} on a ${attempt.kind} with the key`).toBe(403)
        }
      })

      expect(await labelAssignmentsFor(person), 'the key did not detach the creator\'s label').toEqual(personAssignments)
      expect(await labelAssignmentsFor(company), 'the key did not attach a label').toEqual([])
    } finally {
      if (keyId) {
        await apiRequest(request, 'DELETE', `/api/api_keys/keys?id=${encodeURIComponent(keyId)}`, { token: adminToken }).catch(() => undefined)
      }
      await deleteLabel(labelId).catch(() => undefined)
      await deleteEntityIfExists(request, adminToken, '/api/customers/people', personId)
      await deleteEntityIfExists(request, adminToken, '/api/customers/companies', companyId)
      await deleteRoleIfExists(request, adminToken, roleId)
    }
  })
})
