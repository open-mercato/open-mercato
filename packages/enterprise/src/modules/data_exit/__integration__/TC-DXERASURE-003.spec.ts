import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { createExportOrganization, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers'],
}

test('TC-DXERASURE-003: strict hard delete refuses when person participates in a shared deal with another party', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)
    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)

    const p1 = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token,
          selectedOrgId: org.id,
          data: { firstName: 'Shared', lastName: 'One', displayName: `Shared One ${suffix}`, primaryEmail: `s1.${suffix}@example.com` },
        }),
      )
    )?.id!
    const p2 = (
      await readJsonSafe<{ id?: string }>(
        await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
          token,
          selectedOrgId: org.id,
          data: { firstName: 'Shared', lastName: 'Two', displayName: `Shared Two ${suffix}`, primaryEmail: `s2.${suffix}@example.com` },
        }),
      )
    )?.id!

    const dealRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/deals', {
      token,
      selectedOrgId: org.id,
      data: { title: `Shared Deal ${suffix}`, personIds: [p1, p2] },
    })
    expect(dealRes.status()).toBe(201)

    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: p1 }] },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await readJsonSafe<{ canApply: boolean; planHash: string; confirmationPhrase: string; blockers: Array<{ reason: string }> }>(
      previewRes,
    ))!
    expect(preview.canApply).toBe(false)
    expect(preview.blockers.some((b) => b.reason === 'other_party')).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: p1 }] },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(submitRes.status()).toBe(422)

    await withClient(async (c) => {
      const stillThere = await c.query('select count(*)::int as c from customer_entities where id = $1', [p1])
      expect(stillThere.rows[0]?.c).toBe(1)
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
