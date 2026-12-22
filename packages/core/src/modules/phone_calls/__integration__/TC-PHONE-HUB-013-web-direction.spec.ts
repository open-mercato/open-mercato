import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { deletePhoneCallsIfExist, seedPhoneCalls } from './helpers/phoneCallsFixtures'

type CallRow = { external_call_id?: string | null; direction?: string | null }
type ListBody = { items?: CallRow[] }

/**
 * TC-PHONE-HUB-013 — a conversation with no phone leg is stored with `direction = 'web'` and
 * the list filter selects it. A run-unique provider key keeps the query key unique, so the
 * CRUD list cache cannot serve a payload from an earlier run.
 */
test.describe('TC-PHONE-HUB-013: web direction', () => {
  test('direction=web returns the seeded web conversation only', async ({ request }) => {
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const providerKey = `qa-web-${stamp}`
    const webCallId = `qa-phone-hub-013-web-${stamp}`
    const inboundCallId = `qa-phone-hub-013-inbound-${stamp}`
    let seeded: string[] = []

    try {
      const token = await getAuthToken(request)
      const scope = getTokenScope(token)
      seeded = await seedPhoneCalls([
        { organizationId: scope.organizationId, tenantId: scope.tenantId, providerKey, externalCallId: webCallId, direction: 'web', status: 'completed' },
        { organizationId: scope.organizationId, tenantId: scope.tenantId, providerKey, externalCallId: inboundCallId, direction: 'inbound', status: 'completed' },
      ])

      const read = async (direction: string) => {
        const response = await apiRequest(
          request,
          'GET',
          `/api/phone_calls/calls?providerKey=${encodeURIComponent(providerKey)}&direction=${direction}&pageSize=100`,
          { token },
        )
        expect(response.status()).toBe(200)
        return ((await readJsonSafe<ListBody>(response))?.items ?? [])
      }

      const web = await read('web')
      expect(web.map((item) => item.external_call_id)).toEqual([webCallId])
      expect(web[0]?.direction).toBe('web')

      const inbound = await read('inbound')
      expect(inbound.map((item) => item.external_call_id)).toEqual([inboundCallId])
    } finally {
      await deletePhoneCallsIfExist(seeded)
    }
  })
})
