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

    const addressRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/addresses', {
      token,
      selectedOrgId: org.id,
      data: { entityId: personId, addressLine1: marker, isPrimary: true },
    })
    expect(addressRes.status()).toBe(201)
    const addressId = (await readJsonSafe<{ id: string }>(addressRes))?.id
    expect(addressId).toBeTruthy()

    type AuditEntry = { id: string; snapshotBefore: unknown; snapshotAfter: unknown }
    async function readPersonAudit() {
      const response = await apiRequestWithSelectedOrg(
        request, 'GET', `/api/audit_logs/audit-logs/actions?resourceId=${personId}`,
        { token, selectedOrgId: org.id },
      )
      expect(response.status()).toBe(200)
      return (await readJsonSafe<{ items: AuditEntry[] }>(response))?.items ?? []
    }

    const readAuditStorage = (auditId: string) => withClient(async (client) => {
      const result = await client.query<{
        stripped_at: Date | null
        snapshot_before: unknown
        snapshot_after: unknown
        command_payload: unknown
      }>(
        `select stripped_at, snapshot_before, snapshot_after, command_payload from action_logs
         where id = $1 and tenant_id = $2 and organization_id = $3`,
        [auditId, org.tenantId, org.id],
      )
      return result.rows[0]
    })

    let personAudit: AuditEntry | undefined
    await expect.poll(async () => {
      personAudit = (await readPersonAudit()).find((entry) => JSON.stringify(entry.snapshotAfter ?? null).includes(marker))
      return personAudit?.id
    }).toBeTruthy()
    const auditId = personAudit!.id
    const before = await readAuditStorage(auditId)
    expect(before?.stripped_at).toBeNull()
    expect(before?.snapshot_after).not.toBeNull()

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
      withClient(async (client) => {
        await client.query('delete from data_exit_run_items where run_id = $1', [runId])
        await client.query('delete from data_exit_runs where id = $1', [runId])
      }),
    )

    await drainIntegrationQueue('data-exit-run')
    const detail = await getRunDetail(request, token, runId)
    expect(detail.body?.run.status).toBe('completed')
    expect(detail.body).toHaveProperty('erasureReport')
    expect(JSON.stringify(detail.body).toLowerCase()).not.toContain(marker.toLowerCase())

    const after = await readAuditStorage(auditId)
    expect(after?.stripped_at).toBeTruthy()
    expect(after?.snapshot_before).toBeNull()
    expect(after?.snapshot_after).toBeNull()
    expect(after?.command_payload).toBeNull()
    expect(JSON.stringify(await readPersonAudit())).not.toContain(marker)

    // Column-level residue scan across subject, audit, index, and data_exit run tables
    await withClient(async (client) => {
      const personCount = await client.query<{ count: number }>('select count(*)::int as count from customer_entities where id = $1', [personId])
      expect(personCount.rows[0]?.count).toBe(0)

      const addressCount = await client.query<{ count: number }>(
        'select count(*)::int as count from customer_addresses where id = $1 and tenant_id = $2 and organization_id = $3',
        [addressId, org.tenantId, org.id],
      )
      expect(addressCount.rows[0]?.count).toBe(0)

      const indexResidue = await client.query<{ count: number }>(
        `select count(*)::int as count from entity_indexes
         where tenant_id = $1 and entity_id = $2 and deleted_at is null`,
        [org.tenantId, personId],
      )
      expect(indexResidue.rows[0]?.count).toBe(0)
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
