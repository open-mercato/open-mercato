import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createFeatureToggleFixture, deleteFeatureToggleIfExists } from '@open-mercato/core/helpers/integration/featureTogglesFixtures'

test('TC-FT-017: changing a toggle type requires compatible defaults and tenant overrides', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const admin = await getAuthToken(request, 'admin')
  const identifier = `qa_toggle_${randomUUID()}`
  const toggleId = await createFeatureToggleFixture(request, token, {
    identifier, name: identifier, type: 'boolean', defaultValue: true,
  })
  const override = (value?: boolean | string) => apiRequest(request, 'PUT', '/api/feature_toggles/overrides', {
    token: admin, data: { toggleId, isOverride: value !== undefined, overrideValue: value },
  })
  const changeType = (defaultValue?: number) => apiRequest(request, 'PUT', '/api/feature_toggles/global', {
    token, data: { id: toggleId, type: 'number', defaultValue },
  })
  try {
    expect((await override('false')).status()).toBe(400)
    expect((await changeType()).status()).toBe(400)
    expect((await override(false)).status()).toBe(200)
    expect((await changeType(0)).status()).toBe(400)
    expect((await override()).status()).toBe(200)
    expect((await changeType(0)).status()).toBe(200)
  } finally {
    await override().catch(() => undefined)
    await deleteFeatureToggleIfExists(request, token, toggleId)
  }
})
