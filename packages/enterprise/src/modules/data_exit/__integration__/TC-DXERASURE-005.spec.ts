import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'auth'],
}

test('TC-DXERASURE-005: refuses anonymizing or hard-deleting the last superadmin via protected_role_floor', async ({
  request,
}) => {
  const token = await getAuthToken(request, 'superadmin')
  const { sub } = getTokenContext(token)
  expect(sub).toBeTruthy()

  for (const mode of ['anonymize', 'hard_delete'] as const) {
    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        mode,
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'auth:user', id: sub }] },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = await readJsonSafe<{
      canApply: boolean
      blockers: Array<{ reason: string; canFallbackAnonymize: boolean }>
    }>(previewRes)
    expect(preview?.canApply).toBe(false)
    expect(preview?.blockers.some((b) => b.reason === 'protected_role_floor' && !b.canFallbackAnonymize)).toBe(true)
  }
})
