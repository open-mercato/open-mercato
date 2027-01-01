import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { createMultiOrgAdmin } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  lookup,
  restoreIntegration,
  saveCredentials,
  setIntegrationEnabled,
  snapshotIntegration,
  VALID_NIP,
} from './helpers/fixtures'

/**
 * TC-GUS-003: fail-open lookup contract
 *
 * - Disabled integration → 200 { ok:false, reason:'not_configured' }.
 * - Production without an API key → 200 { ok:false, reason:'not_configured' }.
 *
 * Neither case reaches the GUS endpoint, so the test does not depend on the
 * external service. Rejected keys and upstream outages are covered by the unit
 * tests of the lookup and the route.
 *
 * Self-contained: the integration state and credentials are restored in `finally`.
 * Skips itself when a real API key is configured or credentials cannot be read,
 * so it never clobbers a shared environment.
 */
test.describe('TC-GUS-003: GUS REGON fail-open lookup contract', () => {
  test('status and lookup use the selected organization of a tenant administrator', async ({ request }) => {
    const actor = await createMultiOrgAdmin(request, {
      label: 'gus-selection',
      features: ['gus_regon.lookup', 'integrations.manage', 'integrations.credentials.manage'],
    })
    const selected = { token: actor.token, headers: actor.selectedOrgHeaders }
    try {
      const credentials = await apiRequest(request, 'PUT', '/api/integrations/gus_regon/credentials', {
        ...selected, data: { credentials: { environment: 'production', apiKey: '' } },
      })
      expect(credentials.status()).toBe(200)
      for (const isEnabled of [false, true]) {
        const updated = await apiRequest(request, 'PUT', '/api/integrations/gus_regon/state', {
          ...selected, data: { isEnabled },
        })
        expect(updated.status()).toBe(200)
        const status = await apiRequest(request, 'GET', '/api/gus_regon/status', selected)
        expect(status.status()).toBe(200)
        expect(await status.json()).toMatchObject({
          enabled: isEnabled, environment: 'production', lookupAvailable: false,
        })
      }
      const result = await apiRequest(request, 'GET', `/api/gus_regon/lookup?nip=${VALID_NIP}`, selected)
      expect(result.status()).toBe(200)
      expect(await result.json()).toEqual({ ok: false, reason: 'not_configured' })
    } finally {
      try {
        await withClient(async (client) => {
          const scope = [actor.tenantId, actor.otherOrgId, 'gus_regon']
          await client.query('delete from integration_credentials where tenant_id = $1 and organization_id = $2 and integration_id = $3', scope)
          await client.query('delete from integration_states where tenant_id = $1 and organization_id = $2 and integration_id = $3', scope)
        })
      } finally {
        await actor.cleanup()
      }
    }
  })

  test('reports not_configured for a disabled integration and for production without a key', async ({ request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const snapshot = await snapshotIntegration(request, token)
    test.skip(snapshot.credentials === null, 'Integration credentials cannot be read on this environment')
    test.skip(snapshot.apiKeyConfigured, 'A GUS API key is already configured on this environment')

    try {
      await setIntegrationEnabled(request, token, false)
      const disabled = await lookup(request, token, VALID_NIP)
      expect(disabled.status()).toBe(200)
      expect(await disabled.json()).toEqual({ ok: false, reason: 'not_configured' })

      await saveCredentials(request, token, { environment: 'production', apiKey: '' })
      await setIntegrationEnabled(request, token, true)
      const missingKey = await lookup(request, token, VALID_NIP)
      expect(missingKey.status()).toBe(200)
      expect(await missingKey.json()).toEqual({ ok: false, reason: 'not_configured' })
    } finally {
      await restoreIntegration(request, token, snapshot)
    }
  })
})
