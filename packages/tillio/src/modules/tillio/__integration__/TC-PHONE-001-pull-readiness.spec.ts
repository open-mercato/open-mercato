import { expect, test } from '@playwright/test'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

type ReadinessBody = {
  ok?: boolean
  environmentReady?: boolean
  operatorAttached?: boolean
  envDrift?: boolean
  blocker?: string | null
  operatorId?: string | null
  plugin?: string | null
}

/**
 * TC-PHONE-001 — the pull readiness probe reports an unconfigured Tillio environment.
 *
 * GET /api/tillio/pull only reads config out of the database; it never calls Tillio.
 * On a fresh environment no Tillio credentials exist, so readiness must report the
 * `environment_not_ready` blocker rather than erroring. This asserts the module's own
 * readiness contract — the blocker precedence rules themselves are unit-tested in
 * packages/tillio/src/modules/tillio/__tests__/pull-readiness.test.ts.
 */
test.describe('TC-PHONE-001: Tillio pull readiness', () => {
  test('reports environment_not_ready when Tillio is not configured', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const response = await apiRequest(request, 'GET', '/api/tillio/pull', { token })

    expect(response.status(), 'the readiness probe should be reachable').toBe(200)

    const body = await readJsonSafe<ReadinessBody>(response)
    expect(body?.ok, 'readiness responds ok even when blocked').toBe(true)
    expect(body?.environmentReady, 'no Tillio credentials means the environment is not ready').toBe(false)
    expect(body?.operatorAttached, 'no operator can be attached without an environment').toBe(false)
    expect(body?.blocker, 'the environment blocker should be reported').toBe('environment_not_ready')
    expect(body?.operatorId, 'no operator id without an operator').toBeNull()
  })
})

test('TC-PHONE-001: selected organization owns the operator configuration and pull time zone', async ({ request }) => {
  const actor = await createMultiOrgAdmin(request, {
    label: 'tillio-selection',
    features: ['integrations.manage', 'integrations.credentials.manage', 'tillio.manage', 'phone_calls.manage'],
  })
  const selected = { token: actor.token, headers: actor.selectedOrgHeaders }
  try {
    const save = (timeZone: string) => apiRequest(request, 'PUT', '/api/integrations/tillio/credentials', {
      ...selected, data: { credentials: {
        apiUrl: 'https://tillio.example.org', apiKey: 'fixture', tenantSystemId: 'selected', timeZone,
      } },
    })
    const invalid = await save('Unknown/Zone')
    expect(invalid.status()).toBe(422)
    expect(await invalid.json()).toMatchObject({
      details: { fieldErrors: { timeZone: expect.stringContaining('Tillio') } },
    })
    for (const timeZone of ['Europe/Berlin', '  ']) {
      const result = await save(timeZone)
      expect(result.status()).toBe(200)
      const readiness = await apiRequest(request, 'GET', '/api/tillio/pull', selected)
      expect(readiness.status()).toBe(200)
      expect(await readiness.json()).toMatchObject({ timeZone: timeZone.trim() || 'Europe/Warsaw' })
    }
    const operators = await apiRequest(request, 'GET', '/api/tillio/operators', selected)
    expect(operators.status()).toBe(200)
    expect(await operators.json()).toMatchObject({ tenantSystemId: 'selected', operators: [] })
    const home = await apiRequest(request, 'GET', '/api/tillio/operators', {
      token: actor.token, headers: { Cookie: `om_selected_org=${actor.homeOrgId}` },
    })
    expect(home.status()).toBe(200)
    expect((await home.json()).tenantSystemId).not.toBe('selected')
  } finally {
    try {
      await withClient(async (client) => {
        await client.query('delete from integration_credentials where tenant_id = $1 and organization_id = $2 and integration_id = $3', [
          actor.tenantId, actor.otherOrgId, 'tillio',
        ])
      })
    } finally {
      await actor.cleanup()
    }
  }
})
