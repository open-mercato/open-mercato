import { randomInt } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  expectTokenConsumed,
  listUndoable,
  undoOk,
} from '@open-mercato/core/helpers/integration/undoHarness'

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

test.describe('TC-CAT-7010: Bulk product delete audit undo restores product and variants', () => {
  test('bulk-deleted product can be undone via shared undo harness and cannot be double-undone', async ({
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

      // Find the undoable audit entry via shared undoHarness (no cross-module URL coupling).
      const logsBody = (await listUndoable(request, token, {
        resourceId: createdProductIds[0],
        pageSize: '10',
      })) as ActionLogListResponse | null
      const deleteLog = (logsBody?.items ?? []).find(
        (item) => item.commandId === 'catalog.products.delete' && item.resourceId === createdProductIds[0],
      )
      expect(deleteLog, 'bulk delete should create a catalog.products.delete audit entry').toBeTruthy()
      expect(deleteLog?.actorUserId, 'bulk delete audit entry should record the actor').toBeTruthy()
      expect(deleteLog?.undoToken, 'bulk delete audit entry should carry an undo token').toBeTruthy()

      await undoOk(request, token, deleteLog!.undoToken!, 'catalog bulk delete undo')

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

      // Consumed undo token cannot be reused.
      await expectTokenConsumed(request, token, deleteLog!.undoToken!, 'catalog bulk delete double undo')
    } finally {
      for (const productId of createdProductIds) {
        await apiRequest(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, {
          token,
        }).catch(() => undefined)
      }
    }
  })
})
