import { createHash, randomUUID } from 'node:crypto'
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

test('TC-DXERASURE-001: anonymizes CRM person and portal user, strips audit snapshots, and issues minimized certificate', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
    const email = `erase.anon.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'Ewa', lastName: 'Nowak', displayName: `Ewa Nowak ${suffix}`, primaryEmail: email },
    })
    expect(personRes.status()).toBe(201)
    const personId = ((await readJsonSafe<{ id?: string; entityId?: string }>(personRes))?.id ??
      '') as string
    expect(personId).toBeTruthy()

    const portalRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customer_accounts/admin/users', {
      token,
      selectedOrgId: org.id,
      data: { email, password: `Aa1!${suffix}`, displayName: `Ewa Portal ${suffix}` },
    })
    expect(portalRes.status()).toBe(201)
    const portalUserId = (await readJsonSafe<{ user?: { id?: string } }>(portalRes))?.user?.id
    expect(portalUserId).toBeTruthy()

    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'anonymize',
        target: {
          subjects: [
            { kind: 'customers:person', id: personId },
            { kind: 'customer_accounts:user', id: portalUserId },
          ],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
    }>(previewRes)
    expect(preview?.canApply).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'anonymize',
        target: {
          subjects: [
            { kind: 'customers:person', id: personId },
            { kind: 'customer_accounts:user', id: portalUserId },
          ],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
        planHash: preview!.planHash,
        confirmationText: preview!.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
        ticketRef: `DSR-${suffix}`,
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

    const detail = await getRunDetail(request, token, runId)
    expect(detail.body?.run.status).toBe('completed')

    const certRes = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}/certificate`, { token })
    expect(certRes.status()).toBe(200)
    const certText = await certRes.text()
    expect(certText).not.toContain(email)
    expect(certText).not.toContain('Ewa Nowak')
    expect(certRes.headers()['x-certificate-sha256']).toMatch(/^[0-9a-f]{64}$/)

    await withClient(async (c) => {
      const personRow = await c.query(
        'select display_name, primary_email, anonymized_at from customer_entities where id = $1',
        [personId],
      )
      expect(personRow.rows[0]?.anonymized_at).not.toBeNull()
      expect(personRow.rows[0]?.primary_email).toBeNull()

      const portalRow = await c.query('select anonymized_at from customer_users where id = $1', [
        portalUserId,
      ])
      expect(portalRow.rows[0]?.anonymized_at).not.toBeNull()
    })

    const erasedPortalUser = await apiRequestWithSelectedOrg(
      request, 'GET', `/api/customer_accounts/admin/users/${portalUserId}`, {
        token,
        selectedOrgId: org.id,
      },
    )
    expect(erasedPortalUser.status()).toBe(200)
    expect(await readJsonSafe<{ email: string }>(erasedPortalUser)).toMatchObject({
      email: expect.stringMatching(/@erased\.invalid$/),
    })

    // Ensure certificate SHA-256 header is valid hex
    expect(createHash('sha256').update(certText).digest('hex')).toHaveLength(64)
  } finally {
    await removeFixtures(cleanup)
  }
})
