import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

export const integrationMeta = { dependsOnModules: ['progress'] }

const BULK_DELETE_QUEUE = 'catalog-product-bulk-delete'

type CreateResponse = { id?: string }
type BulkDeleteResponse = { ok?: boolean; progressJobId?: string | null }
type ActionLogRow = {
  id: string
  commandId: string
  resourceId?: string | null
  executionState?: string | null
  undoToken?: string | null
  actorUserId?: string | null
}
type ActionLogListResponse = { items?: ActionLogRow[] }

async function waitForJobDone(
  request: Parameters<typeof apiRequest>[0],
  token: string,
  jobId: string,
) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    await drainIntegrationQueue(BULK_DELETE_QUEUE)
    const res = await apiRequest(request, 'GET', `/api/progress/jobs/${encodeURIComponent(jobId)}`, { token })
    if (res.ok()) {
      const body = await readJsonSafe<{ status?: string }>(res)
      if (body?.status === 'completed') return
      if (body?.status === 'failed' || body?.status === 'cancelled') {
        throw new Error(`Bulk delete job ${jobId} ended with status=${body.status}`)
      }
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error(`Timed out waiting for bulk delete job ${jobId}`)
}

test.describe('TC-CAT-7010: Bulk product delete audit undo and localized undo errors', () => {
  test('bulk-deleted product can be undone via audit logs and unavailable tokens localize for Polish', async ({
    request,
  }) => {
    test.slow()
    const token = await getAuthToken(request, 'admin')
    const stamp = `${Date.now()}-${randomInt(1_000_000)}`
    const createdProductIds: string[] = []

    try {
      for (const idx of [1, 2]) {
        const res = await apiRequest(request, 'POST', '/api/catalog/products', {
          token,
          data: { title: `QA7010 Bulk Product ${idx} ${stamp}`, sku: `QA7010-${idx}-${stamp}` },
        })
        expect(res.status()).toBe(201)
        const body = await readJsonSafe<CreateResponse>(res)
        const productId = expectId(body?.id, `product ${idx} id`)
        createdProductIds.push(productId)

        const varRes = await apiRequest(request, 'POST', '/api/catalog/variants', {
          token,
          data: {
            productId,
            name: `Variant ${idx}`,
            sku: `QA7010-VAR-${idx}-${stamp}`,
            isDefault: true,
            isActive: true,
          },
        })
        expect(varRes.status()).toBe(201)
      }

      const bulkRes = await apiRequest(request, 'POST', '/api/catalog/bulk-delete', {
        token,
        data: { confirm: true, ids: createdProductIds, scope: 'selected' },
      })
      expect(bulkRes.status()).toBe(202)
      const bulkBody = await readJsonSafe<BulkDeleteResponse>(bulkRes)
      const jobId = expectId(bulkBody?.progressJobId, 'bulk delete progressJobId')
      await waitForJobDone(request, token, jobId)

      // Confirm first product is deleted.
      const beforeUndoList = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?ids=${encodeURIComponent(createdProductIds[0])}`,
        { token },
      )
      expect(beforeUndoList.ok()).toBe(true)
      const beforeBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(beforeUndoList)
      expect((beforeBody?.items ?? []).some((p) => p.id === createdProductIds[0])).toBe(false)

      // Find the audit log entry for the first bulk-deleted product and undo it.
      const logsRes = await apiRequest(
        request,
        'GET',
        `/api/audit_logs/audit-logs/actions?resourceId=${encodeURIComponent(createdProductIds[0])}&pageSize=10`,
        { token },
      )
      expect(logsRes.ok()).toBe(true)
      const logsBody = await readJsonSafe<ActionLogListResponse>(logsRes)
      const deleteLog = (logsBody?.items ?? []).find(
        (item) => item.commandId === 'catalog.products.delete' && item.resourceId === createdProductIds[0],
      )
      expect(deleteLog, 'bulk delete should create a catalog.products.delete audit entry').toBeTruthy()
      expect(deleteLog?.actorUserId, 'bulk delete audit entry should record the actor').toBeTruthy()
      expect(deleteLog?.undoToken, 'bulk delete audit entry should carry an undo token').toBeTruthy()

      const undoRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token,
        data: { undoToken: deleteLog!.undoToken },
      })
      expect(undoRes.status(), 'undoing a bulk-deleted product should succeed').toBe(200)

      // Product and its variant are restored.
      const afterUndoList = await apiRequest(
        request,
        'GET',
        `/api/catalog/products?ids=${encodeURIComponent(createdProductIds[0])}`,
        { token },
      )
      expect(afterUndoList.ok()).toBe(true)
      const afterBody = await readJsonSafe<{ items?: Array<{ id: string }> }>(afterUndoList)
      expect((afterBody?.items ?? []).some((p) => p.id === createdProductIds[0])).toBe(true)

      const variantsRes = await apiRequest(
        request,
        'GET',
        `/api/catalog/variants?productId=${encodeURIComponent(createdProductIds[0])}`,
        { token },
      )
      expect(variantsRes.ok()).toBe(true)
      const variantsBody = await readJsonSafe<{ items?: Array<{ sku?: string }> }>(variantsRes)
      expect((variantsBody?.items ?? []).some((v) => v.sku === `QA7010-VAR-1-${stamp}`)).toBe(true)

      // Re-using the consumed token under Polish locale returns localized Polish error, not raw English.
      const polishReuseRes = await apiRequest(request, 'POST', '/api/audit_logs/audit-logs/actions/undo', {
        token,
        headers: { cookie: 'locale=pl' },
        data: { undoToken: deleteLog!.undoToken },
      })
      expect(polishReuseRes.status()).toBe(400)
      const polishBody = await readJsonSafe<{ error?: string }>(polishReuseRes)
      expect(polishBody?.error).toBe('Token cofania jest niedostępny')
    } finally {
      for (const productId of createdProductIds) {
        await apiRequest(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, {
          token,
        }).catch(() => undefined)
      }
    }
  })
})
