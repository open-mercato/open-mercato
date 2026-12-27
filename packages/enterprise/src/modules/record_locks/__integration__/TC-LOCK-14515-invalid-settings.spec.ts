import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getRecordLockSettings, saveRecordLockSettings } from './helpers/recordLocks'

export const integrationMeta = { dependsOnModules: ['auth', 'configs', 'record_locks'] }

test('TC-LOCK-14515 unreadable settings leave the current tenant policy and version unchanged', async ({ request }) => {
  const token = await getAuthToken(request, 'superadmin')
  const path = '/api/record_locks/settings'
  const original = await getRecordLockSettings(request, token)
  try {
    const customized = { ...original, timeoutSeconds: 600, enabledResources: ['customers.company'] }
    await saveRecordLockSettings(request, token, customized)
    const snapshot = await readJsonSafe<{ settings: typeof customized; updatedAt: string }>(
      await apiRequest(request, 'GET', path, { token }),
    )
    expect(snapshot?.settings).toEqual(customized)
    expect(snapshot?.updatedAt).toBeTruthy()
    for (const data of ['{"enabled":', '']) {
      const rejected = await apiRequest(request, 'POST', path, {
        token, data: Buffer.from(data, 'utf8'), headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: snapshot!.updatedAt },
      })
      expect(rejected.status()).toBe(400)
      expect(await readJsonSafe(await apiRequest(request, 'GET', path, { token }))).toEqual(snapshot)
    }
  } finally {
    await saveRecordLockSettings(request, token, original)
  }
})
