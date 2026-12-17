import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createMinimalRoleUser } from '@open-mercato/core/helpers/integration/scopedActorFixtures'

export const integrationMeta = { dependsOnModules: ['customers', 'directory', 'auth'] }

test('TC-CRM-12791: rejected body and cookie selections never mutate labels in the fallback organization', async ({ request }) => {
  const actor = await createMinimalRoleUser(request, {
    label: 'label-write-selection',
    features: ['customers.people.view', 'customers.people.manage', 'customers.companies.view', 'customers.companies.manage'],
  })
  const unavailableOrganizationId = randomUUID()
  const marker = `QA label selection ${randomUUID()}`
  let companyId: string | null = null
  let labelId: string | null = null
  try {
    companyId = await createCompanyFixture(request, actor.token, marker)
    const created = await apiRequest(request, 'POST', '/api/customers/labels', {
      token: actor.token,
      data: { label: marker, organizationId: actor.homeOrgId },
    })
    expect(created.status()).toBe(201)
    const body = await readJsonSafe<{ id: string }>(created)
    expect(body?.id).toBeTruthy()
    labelId = body!.id
    const assigned = await apiRequest(request, 'POST', '/api/customers/labels/assign', {
      token: actor.token,
      data: { labelId, entityId: companyId, organizationId: actor.homeOrgId },
    })
    expect(assigned.status()).toBe(201)

    for (const selection of ['body', 'cookie'] as const) {
      const options = selection === 'cookie'
        ? { headers: { Cookie: `om_selected_org=${unavailableOrganizationId}` } }
        : {}
      const selectedBody = selection === 'body' ? { organizationId: unavailableOrganizationId } : {}
      for (const [path, data] of [
        ['/api/customers/labels', { label: `${marker}-rejected`, ...selectedBody }],
        ['/api/customers/labels/assign', { labelId, entityId: companyId, ...selectedBody }],
        ['/api/customers/labels/unassign', { labelId, entityId: companyId, ...selectedBody }],
      ] as const) {
        const response = await apiRequest(request, 'POST', path, { token: actor.token, ...options, data })
        expect(response.status(), `${selection} selection on ${path}`).toBe(422)
        expect(await readJsonSafe(response)).toMatchObject({ code: 'organization_selection_invalid' })
      }
    }

    await withClient(async (client) => {
      const labels = await client.query<{ id: string }>(
        'select id from customer_labels where tenant_id = $1 and organization_id = $2 and label = $3',
        [actor.tenantId, actor.homeOrgId, `${marker}-rejected`],
      )
      const assignments = await client.query<{ id: string }>(
        'select id from customer_label_assignments where tenant_id = $1 and organization_id = $2 and label_id = $3 and entity_id = $4',
        [actor.tenantId, actor.homeOrgId, labelId, companyId],
      )
      expect(labels.rows).toHaveLength(0)
      expect(assignments.rows).toHaveLength(1)
    })
    const unassigned = await apiRequest(request, 'POST', '/api/customers/labels/unassign', {
      token: actor.token,
      data: { labelId, entityId: companyId, organizationId: actor.homeOrgId },
    })
    expect(unassigned.status()).toBe(200)
    await withClient(async (client) => {
      const assignments = await client.query<{ id: string }>(
        'select id from customer_label_assignments where tenant_id = $1 and organization_id = $2 and label_id = $3 and entity_id = $4',
        [actor.tenantId, actor.homeOrgId, labelId, companyId],
      )
      expect(assignments.rows).toHaveLength(0)
    })
  } finally {
    if (companyId) await deleteEntityIfExists(request, actor.token, '/api/customers/companies', companyId)
    if (labelId) {
      await withClient(async (client) => {
        await client.query('delete from customer_label_assignments where tenant_id = $1 and organization_id = $2 and label_id = $3', [actor.tenantId, actor.homeOrgId, labelId])
        await client.query('delete from customer_labels where tenant_id = $1 and organization_id = $2 and id = $3', [actor.tenantId, actor.homeOrgId, labelId])
      })
    }
    await actor.cleanup()
  }
})
