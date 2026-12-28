import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { apiRequestWithSelectedOrg } from '@open-mercato/core/helpers/integration/authFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { createExportOrganization, getRunDetail, removeFixtures } from './helpers/dataExit'

export const integrationMeta = {
  dependsOnModules: ['data_exit', 'customers', 'sales'],
}

test('TC-DXERASURE-013: commercial order blocks strict hard delete with legal_retention and falls back to allowlisted anonymization', async ({
  request,
}) => {
  expect(process.env.DATABASE_URL?.trim()).toBeTruthy()
  const token = await getAuthToken(request, 'superadmin')
  const cleanup: Array<() => Promise<unknown>> = []

  try {
    const org = await createExportOrganization(request, token)
    cleanup.unshift(org.remove)

    const suffix = randomUUID().replaceAll('-', '').slice(0, 10)
    const email = `dxerasure.013.${suffix}@example.com`

    const personRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/customers/people', {
      token,
      selectedOrgId: org.id,
      data: { firstName: 'Buyer', lastName: 'Retained', displayName: `Buyer Retained ${suffix}`, primaryEmail: email },
    })
    expect(personRes.status()).toBe(201)
    const personId = (await readJsonSafe<{ id?: string }>(personRes))?.id ?? ''
    expect(personId).toBeTruthy()

    const orderId = randomUUID()
    const invoiceId = randomUUID()
    await withClient(async (c) => {
      await c.query(
        `insert into sales_orders (id, organization_id, tenant_id, order_number, currency_code, customer_entity_id, customer_snapshot, comments, created_at, updated_at)
         values ($1, $2, $3, $4, 'EUR', $5, $6::jsonb, 'Private buyer note', now(), now())`,
        [
          orderId,
          org.id,
          org.tenantId,
          `ORD-DX13-${suffix}`,
          personId,
          JSON.stringify({
            customer: { id: personId, kind: 'person', displayName: `Buyer Retained ${suffix}`, primaryEmail: email, primaryPhone: '+48123123123' },
            contact: { firstName: 'Buyer', lastName: 'Retained' },
          }),
        ],
      )
      await c.query(
        `insert into sales_invoices (id, organization_id, tenant_id, order_id, invoice_number, currency_code, created_at, updated_at)
         values ($1, $2, $3, $4, $5, 'EUR', now(), now())`,
        [invoiceId, org.id, org.tenantId, orderId, `INV-DX13-${suffix}`],
      )
    })
    cleanup.unshift(() =>
      withClient(async (c) => {
        await c.query('delete from sales_invoices where id = $1', [invoiceId])
        await c.query('delete from sales_orders where id = $1', [orderId])
      }),
    )

    // 1. Strict hard delete preview MUST refuse with legal_retention blocker
    const strictPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'strict',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
      },
    })
    expect(strictPreviewRes.status()).toBe(200)
    const strictPreview = await readJsonSafe<{
      canApply: boolean
      blockers: Array<{ table: string; reason: string; canFallbackAnonymize: boolean }>
    }>(strictPreviewRes)
    expect(strictPreview?.canApply).toBe(false)
    expect(strictPreview?.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: 'sales_orders', reason: 'legal_retention', canFallbackAnonymize: true }),
      ]),
    )

    // 2. Fallback anonymize preview succeeds and strips non-allowlisted PII from the commercial order
    const fallbackPreviewRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure/preview', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
      },
    })
    expect(fallbackPreviewRes.status()).toBe(200)
    const fallbackPreview = await readJsonSafe<{
      canApply: boolean
      planHash: string
      confirmationPhrase: string
    }>(fallbackPreviewRes)
    expect(fallbackPreview?.canApply).toBe(true)

    const submitRes = await apiRequest(request, 'POST', '/api/data_exit/subjects/erasure', {
      token,
      data: {
        organizationId: org.id,
        mode: 'hard_delete',
        hardDeletePolicy: 'fallback_anonymize',
        target: { subjects: [{ kind: 'customers:person', id: personId }] },
        planHash: fallbackPreview!.planHash,
        confirmationText: fallbackPreview!.confirmationPhrase,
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

    const orderReadbackRes = await apiRequestWithSelectedOrg(request, 'GET', `/api/sales/orders?id=${orderId}`, {
      token,
      selectedOrgId: org.id,
    })
    expect(orderReadbackRes.status()).toBe(200)
    const orderReadback = await readJsonSafe<{ items?: Array<{ customerSnapshot?: Record<string, unknown>; comments?: string | null }> }>(
      orderReadbackRes,
    )
    const readbackOrder = orderReadback?.items?.[0]
    expect(readbackOrder).toBeTruthy()
    expect(readbackOrder?.comments ?? null).toBeNull()
    const snapshotJson = JSON.stringify(readbackOrder?.customerSnapshot ?? {})
    expect(snapshotJson).not.toContain(email)
    expect(snapshotJson).not.toContain('+48123123123')
    expect(snapshotJson).toContain(`Buyer Retained ${suffix}`)

    await withClient(async (c) => {
      const personRow = await c.query<{ anonymized_at: Date | null }>(
        'select anonymized_at from customer_entities where id = $1',
        [personId],
      )
      expect(personRow.rows[0]?.anonymized_at).not.toBeNull()
    })
  } finally {
    await removeFixtures(cleanup)
  }
})
