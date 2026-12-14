import { randomBytes, randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  clearUserHomeOrganization,
  createOrganizationInDb,
  deleteOrganizationInDb,
  deleteUserAclInDb,
  setUserAclInDb,
  withClient,
} from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['auth', 'directory', 'entities'] }

/**
 * TC-ENTITIES-12016: an organization-restricted admin cannot write the tenant-wide encryption map.
 *
 * Boundary test for the real API dispatcher -> organization scope resolver -> rbacService chain
 * (issue #12016). Every user here holds `entities.*`, so the organization scope alone decides:
 *   - `organizations: [visibleOrg]` with the home organization outside that list (or no home
 *     organization): the resolver leaves no selected organization for "All organizations" or for
 *     no selection, and the feature gate passes in `visibleOrg`. Before the fix the route then
 *     saved the map with `organization_id IS NULL`, which governs every organization without its
 *     own map. It must answer 400 `organization_scope_required` and write nothing, while an
 *     explicit selection of `visibleOrg` still saves that organization's map.
 *   - `organizations: null` (control): "All organizations" still saves the tenant-wide map.
 *
 * The JWT `orgId` is minted from `users.organization_id` at login, so the home organization is
 * cleared BEFORE login for the variant without one. The per-user ACL rows are written straight to
 * the database before the user logs in, so no RBAC cache entry exists for them yet.
 */

const ENCRYPTION_PATH = '/api/entities/encryption'
const ALL_ORGANIZATIONS_COOKIE = 'om_selected_org=__all__'
const SAVED_FIELDS = [{ field: 'tc_secret' }]

type EncryptionMapRow = {
  tenant_id: string | null
  organization_id: string | null
  fields_json: unknown
}

type Cleanup = {
  adminToken: string | null
  userIds: string[]
  roleIds: string[]
  organizationIds: string[]
  entityIds: string[]
}

function createCleanup(): Cleanup {
  return { adminToken: null, userIds: [], roleIds: [], organizationIds: [], entityIds: [] }
}

function uniqueEntityId(cleanup: Cleanup): string {
  const entityId = `entities:tc_entities_12016_${randomUUID().replaceAll('-', '').slice(0, 12)}`
  cleanup.entityIds.push(entityId)
  return entityId
}

function readTokenOrgId(token: string): string | null {
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { orgId?: string | null }
  return payload.orgId ?? null
}

async function readEncryptionMapRows(entityId: string): Promise<EncryptionMapRow[]> {
  return withClient(async (client) => {
    const result = await client.query<EncryptionMapRow>(
      `select tenant_id::text as tenant_id,
              organization_id::text as organization_id,
              fields_json
         from encryption_maps
        where entity_id = $1
          and deleted_at is null
        order by id asc`,
      [entityId],
    )
    return result.rows
  })
}

async function deleteEncryptionMapRows(entityId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from encryption_maps where entity_id = $1', [entityId])
  })
}

async function createScopedUser(
  request: APIRequestContext,
  adminToken: string,
  cleanup: Cleanup,
  input: { label: string; organizations: string[] | null; keepHomeOrganization: boolean },
): Promise<string> {
  const { tenantId, organizationId } = getTokenContext(adminToken)
  const stamp = randomUUID()
  const email = `tc-entities-12016-${input.label}-${stamp}@example.com`
  const password = `Aa1!${randomBytes(20).toString('hex')}`

  const roleId = await createRoleFixture(request, adminToken, { name: `TC-ENTITIES-12016 ${input.label} ${stamp}` })
  cleanup.roleIds.push(roleId)
  const userId = await createUserFixture(request, adminToken, { email, password, organizationId, roles: [roleId] })
  cleanup.userIds.push(userId)

  await setUserAclInDb({ userId, tenantId, features: ['entities.*'], organizations: input.organizations })
  if (!input.keepHomeOrganization) await clearUserHomeOrganization(userId)

  const token = await getAuthToken(request, email, password)
  expect(
    readTokenOrgId(token),
    input.keepHomeOrganization
      ? 'the user should keep the home organization in the JWT'
      : 'the floating user should have no home organization in the JWT',
  ).toBe(input.keepHomeOrganization ? organizationId : null)
  return token
}

async function saveMap(
  request: APIRequestContext,
  token: string,
  entityId: string,
  cookie: string | null,
) {
  return apiRequest(request, 'POST', ENCRYPTION_PATH, {
    token,
    data: { entityId, fields: SAVED_FIELDS, isActive: true },
    ...(cookie ? { headers: { Cookie: cookie } } : {}),
  })
}

async function runCleanup(request: APIRequestContext, cleanup: Cleanup): Promise<void> {
  for (const userId of cleanup.userIds) {
    await deleteUserAclInDb(userId).catch(() => undefined)
    await deleteUserIfExists(request, cleanup.adminToken, userId)
  }
  for (const roleId of cleanup.roleIds) await deleteRoleIfExists(request, cleanup.adminToken, roleId)
  for (const entityId of cleanup.entityIds) await deleteEncryptionMapRows(entityId).catch(() => undefined)
  for (const organizationId of cleanup.organizationIds) await deleteOrganizationInDb(organizationId).catch(() => undefined)
}

test.describe('TC-ENTITIES-12016: an organization-restricted admin cannot write the tenant-wide encryption map', () => {
  for (const keepHomeOrganization of [true, false]) {
    const variant = keepHomeOrganization ? 'with a home organization outside its visibility list' : 'without a home organization'

    test(`a restricted user gets 400 for the tenant-wide map and still saves its visible organization ${variant}`, async ({ request }) => {
      const cleanup = createCleanup()
      try {
        const adminToken = await getAuthToken(request, 'admin')
        cleanup.adminToken = adminToken
        const { tenantId } = getTokenContext(adminToken)
        const visibleOrganizationId = await createOrganizationInDb({
          name: `TC-ENTITIES-12016 visible org ${randomUUID()}`,
          tenantId,
        })
        cleanup.organizationIds.push(visibleOrganizationId)
        const token = await createScopedUser(request, adminToken, cleanup, {
          label: 'restricted',
          organizations: [visibleOrganizationId],
          keepHomeOrganization,
        })
        const entityId = uniqueEntityId(cleanup)

        for (const cookie of [ALL_ORGANIZATIONS_COOKIE, null]) {
          const response = await saveMap(request, token, entityId, cookie)
          const body = await readJsonSafe<Record<string, unknown>>(response)
          expect(response.status(), `a save with ${cookie ?? 'no organization cookie'} must be refused`).toBe(400)
          expect(body?.code).toBe('organization_scope_required')
        }
        expect(
          await readEncryptionMapRows(entityId),
          'a refused save must not write a tenant-wide or any other encryption map row',
        ).toEqual([])

        const selected = await saveMap(request, token, entityId, `om_selected_org=${visibleOrganizationId}`)
        expect(selected.status(), 'saving the map of a selected visible organization must still work').toBe(200)
        expect(await readEncryptionMapRows(entityId)).toEqual([
          { tenant_id: tenantId, organization_id: visibleOrganizationId, fields_json: SAVED_FIELDS },
        ])
      } finally {
        await runCleanup(request, cleanup)
      }
    })
  }

  test('control: an unrestricted user with all organizations selected still writes the tenant-wide map', async ({ request }) => {
    const cleanup = createCleanup()
    try {
      const adminToken = await getAuthToken(request, 'admin')
      cleanup.adminToken = adminToken
      const { tenantId } = getTokenContext(adminToken)
      const token = await createScopedUser(request, adminToken, cleanup, {
        label: 'unrestricted',
        organizations: null,
        keepHomeOrganization: true,
      })
      const entityId = uniqueEntityId(cleanup)

      const response = await saveMap(request, token, entityId, ALL_ORGANIZATIONS_COOKIE)
      expect(response.status(), 'an unrestricted user must save the tenant-wide map').toBe(200)
      expect(await readEncryptionMapRows(entityId)).toEqual([
        { tenant_id: tenantId, organization_id: null, fields_json: SAVED_FIELDS },
      ])
    } finally {
      await runCleanup(request, cleanup)
    }
  })
})
