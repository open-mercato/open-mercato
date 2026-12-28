import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  deleteOrganizationIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = { dependsOnModules: ['agent_orchestrator'] }

test('pricing history and retirement isolate sibling organizations and handle legacy overrides', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenScope(token)
  const model = `qa-${randomUUID()}`
  const legacyId = randomUUID()
  const rules = [{ meter: 'input', usdPerMillion: '1.00' }, { meter: 'output', usdPerMillion: '2.00' }]
  const base = '/api/agent_orchestrator/pricing'
  const organizations: string[] = []
  const history = async (selectedOrgId: string) => {
    const response = await apiRequestWithSelectedOrg(request, 'GET', `${base}/history?provider=openai&model=${model}`, {
      token, selectedOrgId,
    })
    expect(response.status()).toBe(200)
    return (await readJsonSafe<{ items: Array<{ id: string; retiredAt: string | null }> }>(response))?.items ?? []
  }
  const retire = (selectedOrgId: string, id: string) =>
    apiRequestWithSelectedOrg(request, 'DELETE', `${base}/overrides?id=${id}`, { token, selectedOrgId })
  try {
    for (const suffix of ['A', 'B']) {
      organizations.push(await createOrganizationFixture(request, token, { tenantId, name: `${model}-${suffix}` }))
    }
    const [orgA, orgB] = organizations
    await withClient((client) => client.query(
      `insert into agent_model_price_schedules
         (id, tenant_id, organization_id, provider, model, source, effective_from, rules, created_at, updated_at)
       values ($1, $2, null, 'openai', $3, 'override', now(), $4::jsonb, now(), now())`,
      [legacyId, tenantId, model, JSON.stringify(rules)],
    ))
    const response = await apiRequestWithSelectedOrg(request, 'POST', `${base}/overrides`, {
      token, selectedOrgId: orgA, data: { provider: 'openai', model, rules },
    })
    expect(response.status()).toBe(201)
    const scopedId = expectId((await readJsonSafe<{ id: string }>(response))?.id, 'scoped override')
    expect((await history(orgA)).map((row) => row.id).sort()).toEqual([legacyId, scopedId].sort())
    expect((await history(orgB)).map((row) => row.id)).toEqual([legacyId])
    expect((await retire(orgB, scopedId)).status()).toBe(404)
    expect((await retire(orgA, scopedId)).status()).toBe(200)
    expect((await retire(orgA, legacyId)).status()).toBe(200)
    expect(await history(orgB)).toEqual([expect.objectContaining({ id: legacyId, retiredAt: expect.any(String) })])
  } finally {
    await withClient((client) => client.query(
      "delete from agent_model_price_schedules where tenant_id = $1 and model = $2 and source = 'override'",
      [tenantId, model],
    ))
    for (const id of organizations) await deleteOrganizationIfExists(request, token, id)
  }
})
