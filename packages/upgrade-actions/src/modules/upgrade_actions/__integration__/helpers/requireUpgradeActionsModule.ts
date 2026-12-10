import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export async function requireUpgradeActionsModule(request: APIRequestContext, token: string): Promise<void> {
  const inventory = await apiRequest(request, 'GET', '/api/configs/modules', { token })
  expect(inventory.status()).toBe(200)
  const body = await readJsonSafe<{ modules?: Array<{ id: string }> }>(inventory)
  expect(Array.isArray(body?.modules)).toBe(true)
  test.skip(!body?.modules?.some(({ id }) => id === 'upgrade_actions'), 'Requires the opt-in upgrade_actions module')
}
