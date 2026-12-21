import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createCompanyFixture,
  createPersonFixture,
  deleteEntityIfExists,
} from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

/**
 * TC-PRIVACY-CASCADE-004: Deleting a CRM person linked to a company with both
 * `customer_person_company_roles` and `customer_entity_roles` (including soft-deleted
 * rows) succeeds via `DELETE /api/customers/people` and leaves no role rows for the
 * deleted person while preserving the company and sibling people unchanged.
 *
 * Source: .ai/specs/GDPR/2026-11-16-privacy-coverage.md (Phase 1 / Integration Coverage)
 */

async function readCascadeCounts(personId: string) {
  return withClient(async (client) => {
    const [entities, companyRoles, entityRoles] = await Promise.all([
      client.query<{ count: string }>('select count(*)::text as count from customer_entities where id = $1', [personId]),
      client.query<{ count: string }>(
        'select count(*)::text as count from customer_person_company_roles where person_entity_id = $1',
        [personId],
      ),
      client.query<{ count: string }>(
        'select count(*)::text as count from customer_entity_roles where entity_id = $1',
        [personId],
      ),
    ])
    return {
      entities: Number(entities.rows[0]?.count ?? 0),
      companyRoles: Number(companyRoles.rows[0]?.count ?? 0),
      entityRoles: Number(entityRoles.rows[0]?.count ?? 0),
    }
  })
}

test.describe('TC-PRIVACY-CASCADE-004: person delete removes company roles and entity roles', () => {
  test('deletes a person with company and entity roles while isolating the company and sibling person', async ({ request }) => {
    const token = await getAuthToken(request, 'admin')
    const { userId } = getTokenScope(token)
    expect(userId, 'admin auth token should carry a user id').toBeTruthy()
    const stamp = randomUUID().replace(/-/g, '').slice(0, 12)

    const targetCompanyRoleId = randomUUID()
    const controlCompanyRoleId = randomUUID()

    let companyId: string | null = null
    let targetPersonId: string | null = null
    let controlPersonId: string | null = null
    let targetEntityRoleId: string | null = null
    let softDeletedTargetEntityRoleId: string | null = null
    let controlEntityRoleId: string | null = null
    let companyEntityRoleId: string | null = null
    const createdRoleTypeIds: string[] = []

    try {
      for (const value of [`cascade_owner_${stamp}`, `cascade_archived_${stamp}`, `company_owner_${stamp}`]) {
        const dictRes = await apiRequest(request, 'POST', '/api/customers/dictionaries/person-company-roles', {
          token,
          data: { value, label: value },
        })
        expect(dictRes.status(), await dictRes.text()).toBe(201)
        const dictId = (await readJsonSafe<{ id?: string }>(dictRes))?.id
        if (dictId) createdRoleTypeIds.push(dictId)
      }
      companyId = await createCompanyFixture(request, token, `TC-PRIVACY-CASCADE-004 Co ${stamp}`)
      targetPersonId = await createPersonFixture(request, token, {
        firstName: 'Cascade',
        lastName: `Target ${stamp}`,
        displayName: `Cascade Target ${stamp}`,
      })
      controlPersonId = await createPersonFixture(request, token, {
        firstName: 'Cascade',
        lastName: `Control ${stamp}`,
        displayName: `Cascade Control ${stamp}`,
      })

      // 1. Link both people to the shared company through the real API.
      for (const personId of [targetPersonId, controlPersonId]) {
        const linkRes = await apiRequest(request, 'POST', `/api/customers/people/${personId}/companies`, {
          token,
          data: { companyId, isPrimary: true },
        })
        expect(linkRes.status(), `linking person ${personId} to company should succeed`).toBe(200)
      }

      // 2. Seed person-company role values for both target and control people.
      await withClient(async (client) => {
        await client.query(
          `insert into customer_person_company_roles
            (id, organization_id, tenant_id, person_entity_id, company_entity_id, role_value, created_at)
            select $1, organization_id, tenant_id, id, $3, 'decision_maker', '2026-01-01T00:00:00Z'
            from customer_entities where id = $2`,
          [targetCompanyRoleId, targetPersonId, companyId],
        )
        await client.query(
          `insert into customer_person_company_roles
            (id, organization_id, tenant_id, person_entity_id, company_entity_id, role_value, created_at)
            select $1, organization_id, tenant_id, id, $3, 'billing_contact', '2026-01-01T00:00:00Z'
            from customer_entities where id = $2`,
          [controlCompanyRoleId, controlPersonId, companyId],
        )
      })

      // 3. Assign active + soft-deleted entity roles on the target person, and active roles on control person & company.
      const targetRoleRes = await apiRequest(request, 'POST', `/api/customers/people/${targetPersonId}/roles`, {
        token,
        data: { roleType: `cascade_owner_${stamp}`, userId },
      })
      expect(targetRoleRes.status(), 'assigning entity role to target person should return 201').toBe(201)
      targetEntityRoleId = expectId(
        (await readJsonSafe<{ id?: string }>(targetRoleRes))?.id,
        'target entity role id should be returned',
      )

      const targetSoftRoleRes = await apiRequest(request, 'POST', `/api/customers/people/${targetPersonId}/roles`, {
        token,
        data: { roleType: `cascade_archived_${stamp}`, userId },
      })
      expect(targetSoftRoleRes.status()).toBe(201)
      softDeletedTargetEntityRoleId = expectId(
        (await readJsonSafe<{ id?: string }>(targetSoftRoleRes))?.id,
        'archived target entity role id should be returned',
      )
      const softDeleteRoleRes = await apiRequest(
        request,
        'DELETE',
        `/api/customers/people/${targetPersonId}/roles?roleId=${softDeletedTargetEntityRoleId}`,
        { token },
      )
      expect(softDeleteRoleRes.status(), 'soft-deleting second target entity role should succeed').toBe(200)

      const controlRoleRes = await apiRequest(request, 'POST', `/api/customers/people/${controlPersonId}/roles`, {
        token,
        data: { roleType: `cascade_owner_${stamp}`, userId },
      })
      expect(controlRoleRes.status(), 'assigning entity role to control person should return 201').toBe(201)
      controlEntityRoleId = expectId(
        (await readJsonSafe<{ id?: string }>(controlRoleRes))?.id,
        'control entity role id should be returned',
      )

      const companyRoleRes = await apiRequest(request, 'POST', `/api/customers/companies/${companyId}/roles`, {
        token,
        data: { roleType: `company_owner_${stamp}`, userId },
      })
      expect(companyRoleRes.status(), 'assigning entity role to company should return 201').toBe(201)
      companyEntityRoleId = expectId(
        (await readJsonSafe<{ id?: string }>(companyRoleRes))?.id,
        'company entity role id should be returned',
      )

      // Precondition verification.
      expect(await readCascadeCounts(targetPersonId)).toEqual({
        entities: 1,
        companyRoles: 1,
        entityRoles: 2,
      })

      // 4. Delete the target person through the real CRUD API.
      const deleteRes = await apiRequest(request, 'DELETE', `/api/customers/people?id=${targetPersonId}`, {
        token,
      })
      expect(deleteRes.status(), 'DELETE /api/customers/people should succeed when company and entity roles exist').toBe(200)
      await expect(deleteRes.json()).resolves.toMatchObject({ ok: true })

      // 5. Verify target person and all of its company/entity roles are gone.
      const targetGetAfter = await apiRequest(request, 'GET', `/api/customers/people/${targetPersonId}`, { token })
      expect(targetGetAfter.status(), 'deleted person detail should return 404').toBe(404)

      expect(await readCascadeCounts(targetPersonId)).toEqual({
        entities: 0,
        companyRoles: 0,
        entityRoles: 0,
      })

      // 6. Positive isolation control: company and control person keep their records, link, and roles.
      const companyGetAfter = await apiRequest(request, 'GET', `/api/customers/companies/${companyId}`, { token })
      expect(companyGetAfter.status(), 'company must remain intact').toBe(200)

      const companyRolesAfter = await apiRequest(request, 'GET', `/api/customers/companies/${companyId}/roles`, { token })
      expect(companyRolesAfter.status()).toBe(200)
      const companyRolesBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(companyRolesAfter)
      expect(companyRolesBody?.items?.some((item) => item.id === companyEntityRoleId)).toBe(true)

      const controlGetAfter = await apiRequest(request, 'GET', `/api/customers/people/${controlPersonId}`, { token })
      expect(controlGetAfter.status(), 'control person must remain intact').toBe(200)

      const controlCompaniesAfter = await apiRequest(request, 'GET', `/api/customers/people/${controlPersonId}/companies`, {
        token,
      })
      expect(controlCompaniesAfter.status()).toBe(200)
      const controlCompaniesBody = await readJsonSafe<{ items?: Array<{ companyId: string }> }>(controlCompaniesAfter)
      expect(controlCompaniesBody?.items?.some((item) => item.companyId === companyId)).toBe(true)

      const controlRolesAfter = await apiRequest(request, 'GET', `/api/customers/people/${controlPersonId}/roles`, {
        token,
      })
      expect(controlRolesAfter.status()).toBe(200)
      const controlRolesBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(controlRolesAfter)
      expect(controlRolesBody?.items?.some((item) => item.id === controlEntityRoleId)).toBe(true)

      expect(await readCascadeCounts(controlPersonId)).toEqual({
        entities: 1,
        companyRoles: 1,
        entityRoles: 1,
      })
    } finally {
      await withClient(async (client) => {
        await client.query(
          'delete from customer_person_company_roles where id = any($1::uuid[])',
          [[targetCompanyRoleId, controlCompanyRoleId]],
        )
        const roleIds = [
          targetEntityRoleId,
          softDeletedTargetEntityRoleId,
          controlEntityRoleId,
          companyEntityRoleId,
        ].filter((id): id is string => typeof id === 'string' && id.length > 0)
        if (roleIds.length > 0) {
          await client.query('delete from customer_entity_roles where id = any($1::uuid[])', [roleIds])
        }
      })
      for (const roleTypeId of createdRoleTypeIds) {
        await apiRequest(request, 'DELETE', `/api/customers/dictionaries/person-company-roles/${encodeURIComponent(roleTypeId)}`, { token }).catch(() => {})
      }
      await deleteEntityIfExists(request, token, '/api/customers/people', controlPersonId)
      await deleteEntityIfExists(request, token, '/api/customers/people', targetPersonId)
      await deleteEntityIfExists(request, token, '/api/customers/companies', companyId)
    }
  })
})
