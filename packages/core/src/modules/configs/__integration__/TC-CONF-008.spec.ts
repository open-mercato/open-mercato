import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { modulesResponseSchema } from '../api/openapi'

test.describe('TC-CONF-008: Deployment module inventory', () => {
  test('rejects unsigned requests and default tenant roles', async ({ request }) => {
    const anonymous = await request.get('/api/configs/modules')
    expect(anonymous.status()).toBe(401)

    for (const role of ['employee', 'admin'] as const) {
      const token = await getAuthToken(request, role)
      const forbidden = await apiRequest(request, 'GET', '/api/configs/modules', { token })
      expect(forbidden.status()).toBe(403)
    }
  })

  test('returns a consistent inventory of enabled modules to a superadmin', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const response = await apiRequest(request, 'GET', '/api/configs/modules', { token })
    expect(response.status()).toBe(200)

    const { modules } = modulesResponseSchema.parse(await response.json())
    const byId = new Map(modules.map((entry) => [entry.id, entry]))
    expect(byId.size).toBe(modules.length)
    expect(byId.has('configs')).toBe(true)

    for (const entry of modules) {
      for (const requirement of entry.requires) {
        if (byId.has(requirement)) expect(byId.get(requirement)?.requiredBy).toContain(entry.id)
      }
      for (const dependent of entry.requiredBy) expect(byId.has(dependent)).toBe(true)
      for (const capability of entry.inactiveOptional) {
        expect(entry.optionalRequires).toContain(capability.moduleId)
        expect(byId.has(capability.moduleId)).toBe(false)
        expect(capability.capabilityKey).toBe(`${entry.id}.optionalRequires.${capability.moduleId}`)
      }
    }

    if (process.env.OM_PRESET_BOOT === 'crm') {
      expect(byId.get('customers')?.inactiveOptional.map(({ moduleId }) => moduleId)).toEqual(
        expect.arrayContaining(['resources', 'staff']),
      )
    }
  })
})
