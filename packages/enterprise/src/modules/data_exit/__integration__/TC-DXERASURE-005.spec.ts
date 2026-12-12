import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createIsolatedErasureOrganization, createScopedUser, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'auth'],
}

test('TC-DXERASURE-005: refuses anonymizing or hard-deleting the last protected role holder', async ({ request }) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const superToken = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createIsolatedErasureOrganization(request, superToken, cleanup)
    const token = await createScopedUser(
      request,
      superToken,
      org,
      ['data_exit.view', 'data_exit.subject_anonymize', 'data_exit.subject_delete'],
      cleanup,
    )
    const roleName = `qa-erasure-protected-admin-${randomUUID()}`
    const roleId = await createRoleFixture(request, superToken, { name: roleName, tenantId: org.tenantId })
    cleanup.unshift(() => deleteRoleIfExists(request, superToken, roleId))
    const userId = await createUserFixture(request, superToken, {
      email: `${roleName}@example.com`,
      password: `Aa123!${randomUUID()}`,
      organizationId: org.id,
      roles: [roleId],
    })
    cleanup.unshift(() => deleteUserIfExists(request, superToken, userId))
    await withClient((client) => client.query('update roles set min_active_holders = 1 where id = $1', [roleId]))
    cleanup.unshift(() =>
      withClient((client) => client.query('update roles set min_active_holders = 0 where id = $1', [roleId])),
    )

    for (const mode of ['anonymize', 'hard_delete'] as const) {
      const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token,
        data: {
          organizationId: org.id,
          mode,
          hardDeletePolicy: 'strict',
          target: { subjects: [{ kind: 'auth:user', id: userId }] },
        },
      })
      expect(previewRes.status()).toBe(200)
      const preview = await readJsonSafe<{
        canApply: boolean
        blockers: Array<{ reason: string; canFallbackAnonymize: boolean }>
      }>(previewRes)
      expect(preview?.canApply).toBe(false)
      expect(preview?.blockers).toContainEqual(
        expect.objectContaining({ reason: 'protected_role_floor', canFallbackAnonymize: false }),
      )
    }
  } finally {
    await removeFixtures(cleanup)
  }
})
