import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'customer_accounts', 'audit_logs'],
}

test('TC-DXERASURE-002: strict permanent hard delete physically removes CRM person and portal user', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `erase.hard.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'Jan', lastName: 'Delete', displayName: `Jan Delete ${suffix}`, primaryEmail: email },
    })
    expect(personRes.status()).toBe(201)
    const personId = ((await readJsonSafe<{ id?: string }>(personRes))?.id ?? '') as string

    const portalRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
      token,
      selectedOrgId: org.id,
      data: { email, password: `Aa1!${suffix}`, displayName: `Jan Portal ${suffix}` },
    })
    expect(portalRes.status()).toBe(201)
    const portalUserId = (await readJsonSafe<{ user?: { id?: string } }>(portalRes))?.user?.id!

    for (const [identifier, canApply] of [[email, false], [`rootless.${suffix}@example.com`, true]] as const) {
      const response = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
        token,
        data: {
          organizationId: org.id,
          mode: 'hard_delete',
          target: { verifiedIdentifiers: [{ kind: 'email', value: identifier }] },
        },
      })
      expect(response.status()).toBe(200)
      expect(await readJsonSafe(response)).toMatchObject({
        canApply,
        ...(canApply ? {} : { blockers: expect.arrayContaining([expect.objectContaining({ reason: 'subject_unresolved' })]) }),
      })
    }

    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [
            { kind: 'customers:person', id: personId },
            { kind: 'customer_accounts:user', id: portalUserId },
          ],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await readJsonSafe<{ canApply: boolean; planHash: string; confirmationPhrase: string }>(
      previewRes,
    ))!
    expect(preview.canApply).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [
            { kind: 'customers:person', id: personId },
            { kind: 'customer_accounts:user', id: portalUserId },
          ],
        },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
      },
    })
    expect(submitRes.status()).toBe(202)
    const { runId } = (await readJsonSafe<{ runId: string }>(submitRes))!
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from data_exit_run_items where run_id = $1', [runId])
        await c.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    expect((await getRunDetail(request, token, runId)).body?.run.status).toBe('completed')

    await withClient(async (c) => {
      const personCount = await c.query('select count(*)::int as c from customer_entities where id = $1', [personId])
      expect(personCount.rows[0]?.c).toBe(0)
      const portalCount = await c.query('select count(*)::int as c from customer_users where id = $1', [portalUserId])
      expect(portalCount.rows[0]?.c).toBe(0)
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
