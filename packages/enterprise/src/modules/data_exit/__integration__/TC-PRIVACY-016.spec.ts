import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'audit_logs', 'entities', 'query_index'],
}

test('TC-PRIVACY-016: column-level residue scan finds zero residual subject PII after permanent hard delete', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const marker = `RESIDUE_${randomUUID().replaceAll('-', '').slice(0, 12)}`
    const email = `${marker.toLowerCase()}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: {
        firstName: 'Zero',
        lastName: marker,
        displayName: `Zero ${marker}`,
        primaryEmail: email,
      },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()

    const previewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
      },
    })
    expect(previewRes.status()).toBe(200)
    const preview = (await readJsonSafe<{ planHash: string; confirmationPhrase: string; canApply: boolean }>(previewRes))!
    expect(preview.canApply).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: {
          subjects: [{ kind: 'customers:person', id: personId }],
          verifiedIdentifiers: [{ kind: 'email', value: email }],
        },
        planHash: preview.planHash,
        confirmationText: preview.confirmationPhrase,
        reasonCode: 'dsr_art17_request',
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

    // Column-level residue scan across subject, audit, index, and data_exit run tables
    await withClient(async (c) => {
      const personCount = await c.query<{ c: number }>('select count(*)::int as c from customer_entities where id = $1', [personId])
      expect(personCount.rows[0]?.c).toBe(0)

      const auditResidue = await c.query<{ c: number }>(
        `select count(*)::int as c from action_logs
         where tenant_id = $1 and (
           coalesce(snapshot_before::text, '') ilike $2
           or coalesce(snapshot_after::text, '') ilike $2
           or coalesce(command_payload::text, '') ilike $2
         )`,
        [org.tenantId, `%${marker}%`],
      )
      expect(auditResidue.rows[0]?.c).toBe(0)

      const runResidue = await c.query<{ c: number }>(
        `select count(*)::int as c from data_exit_runs
         where id = $1 and (
           coalesce(subject_request::text, '') ilike $2
           or coalesce(erasure_report::text, '') ilike $2
         )`,
        [runId, `%${marker}%`],
      )
      expect(runResidue.rows[0]?.c).toBe(0)

      const indexResidue = await c.query<{ c: number }>(
        `select count(*)::int as c from entity_indexes
         where tenant_id = $1 and entity_id = $2 and deleted_at is null`,
        [org.tenantId, personId],
      )
      expect(indexResidue.rows[0]?.c).toBe(0)
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
