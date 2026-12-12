import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'auth'],
}

test('TC-DXERASURE-005: refuses anonymizing or hard-deleting the last superadmin via protected_role_floor', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const { tenantId } = getTokenContext(token)
  const superadminId = await withClient(async (c) => {
    const res = await c.query<{ id: string }>(
      `select u.id
       from users u
       join user_roles ur on ur.user_id = u.id and ur.deleted_at is null
       join roles r on r.id = ur.role_id and r.deleted_at is null
       where u.tenant_id = $1 and u.deleted_at is null and r.name = 'superadmin'
       limit 1`,
      [tenantId],
    )
    return res.rows[0]?.id ?? null
  })
  expect(superadminId).toBeTruthy()

  for (const mode of ['anonymize', 'hard_delete'] as const) {
    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        mode,
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'auth:user', id: superadminId! }] },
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
