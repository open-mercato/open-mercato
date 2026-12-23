import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  apiRequestWithSelectedOrg,
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { deleteCatalogProductIfExists } from '@open-mercato/core/helpers/integration/catalogFixtures'
import { expectId, getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

export const integrationMeta = { dependsOnModules: ['catalog', 'progress'] }

const POLL_INTERVAL_MS = 200
const POLL_TIMEOUT_MS = 30_000
const QUEUE_NAME = 'catalog-product-bulk-create'

const TEST_APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
const APP_ROOT = TEST_APP_ROOT ? path.resolve(TEST_APP_ROOT) : path.resolve(process.cwd(), 'apps/mercato')
const APP_QUEUE_BASE_DIR = path.resolve(APP_ROOT, '.mercato/queue')

if (!TEST_APP_ROOT) {
  process.env.QUEUE_BASE_DIR = APP_QUEUE_BASE_DIR
}

type ValidationDetail = {
  path?: Array<string | number>
  message?: string
}

type CrudValidationErrorResponse = {
  error?: string
  details?: ValidationDetail[]
}

type BulkCreateErrorResponse = {
  ok?: boolean
  progressJobId?: string | null
  message?: string
  errors?: Array<{ path: string; message: string }>
}

async function waitForProgressJob(
  request: APIRequestContext,
  token: string,
  jobId: string,
): Promise<{ job: Record<string, unknown>; drained: number }> {
  const drained = await drainIntegrationQueue(QUEUE_NAME, { appRoot: APP_ROOT })
  const deadline = Date.now() + POLL_TIMEOUT_MS
  let last: Record<string, unknown> | null = null
  while (Date.now() < deadline) {
    const response = await apiRequest(request, 'GET', `/api/progress/jobs/${jobId}`, { token })
    if (response.ok()) {
      const body = (await response.json()) as Record<string, unknown>
      last = body
      const status = body.status as string | undefined
      if (status === 'completed' || status === 'failed' || status === 'cancelled') return { job: body, drained }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(`Progress job ${jobId} did not finish within ${POLL_TIMEOUT_MS}ms (drained ${drained}, last status: ${JSON.stringify(last)})`)
}

async function listProductsBySearch(
  request: APIRequestContext,
  token: string,
  search: string,
  selectedOrgId?: string,
): Promise<Array<Record<string, unknown>>> {
  const pathWithQuery = `/api/catalog/products?search=${encodeURIComponent(search)}&withDeleted=false&pageSize=100`
  const response = selectedOrgId
    ? await apiRequestWithSelectedOrg(request, 'GET', pathWithQuery, { token, selectedOrgId })
    : await apiRequest(request, 'GET', pathWithQuery, { token })
  expect(response.status(), `GET ${pathWithQuery} should return 200`).toBe(200)
  const body = (await readJsonSafe<{ items?: Array<Record<string, unknown>> }>(response))
  return body?.items ?? []
}

async function deleteProductInOrgIfExists(
  request: APIRequestContext,
  token: string,
  organizationId: string | null,
  productId: string | null,
): Promise<void> {
  if (!organizationId || !productId) return
  await apiRequestWithSelectedOrg(request, 'DELETE', `/api/catalog/products?id=${encodeURIComponent(productId)}`, {
    token,
    selectedOrgId: organizationId,
  }).catch(() => undefined)
}

/**
 * TC-CAT-13925: Legacy metadata optionSchema / option_schema bounds & ReDoS protection
 * Spec: .ai/specs/2026-12-23-catalog-legacy-option-schema-bounds.md
 */
test.describe('TC-CAT-13925: Catalog legacy option schema bounds', () => {
  test('enforces legacy metadata bounds on create, update, bulk-create, bulk-job failures, and scope checks', async ({ request }) => {
    test.slow()

    const adminToken = await getAuthToken(request, 'admin')
    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenContext(adminToken)
    const stamp = `${Date.now()}${randomUUID().replace(/-/g, '').slice(0, 6)}`
    const password = 'QaValid1!Pass'
    const redosTitle = `a${'-'.repeat(32_000)}a`

    const defaultOrgProductIds: string[] = []
    let orgAId: string | null = null
    let orgBId: string | null = null
    let orgBProductId: string | null = null
    let viewerOnlyRoleId: string | null = null
    let viewerOnlyUserId: string | null = null
    let orgAManagerRoleId: string | null = null
    let orgAManagerUserId: string | null = null

    try {
      // 1. POST /api/catalog/products rejects both legacy keys before persistence
      for (const legacyKey of ['optionSchema', 'option_schema'] as const) {
        const rejectedTitle = `QA-13925-REJECT-CREATE-${legacyKey}-${stamp}`
        const res = await apiRequest(request, 'POST', '/api/catalog/products', {
          token: adminToken,
          data: {
            title: rejectedTitle,
            metadata: {
              [legacyKey]: [{ title: redosTitle, values: [] }],
            },
          },
        })
        expect(res.status(), `POST with 32k dashes in metadata.${legacyKey} must return 400`).toBe(400)
        const body = await readJsonSafe<CrudValidationErrorResponse>(res)
        expect(body?.details).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ['metadata', legacyKey, 0, 'title'],
              message: 'Option title must be at most 255 characters.',
            }),
          ]),
        )
        const persisted = await listProductsBySearch(request, adminToken, rejectedTitle)
        expect(persisted, `Rejected product ${rejectedTitle} must not be persisted`).toHaveLength(0)
      }

      // 2. Valid legacy metadata controls succeed on POST /api/catalog/products
      const createdByKey: Record<'optionSchema' | 'option_schema', string> = {
        optionSchema: '',
        option_schema: '',
      }
      for (const legacyKey of ['optionSchema', 'option_schema'] as const) {
        const title = `QA-13925-VALID-${legacyKey}-${stamp}`
        const res = await apiRequest(request, 'POST', '/api/catalog/products', {
          token: adminToken,
          data: {
            title,
            metadata: {
              [legacyKey]: [
                {
                  title: 'Color',
                  values: [{ label: 'Dark Blue' }, { label: 'a---b' }],
                },
              ],
            },
          },
        })
        expect(res.status(), `POST with valid metadata.${legacyKey} must return 201`).toBe(201)
        const created = await readJsonSafe<{ id?: string }>(res)
        const id = expectId(created?.id, `valid legacy ${legacyKey} product id`)
        createdByKey[legacyKey] = id
        defaultOrgProductIds.push(id)
      }

      // 3. PUT /api/catalog/products rejects both legacy keys before modifying persisted record
      const targetId = createdByKey.optionSchema
      const originalTitle = `QA-13925-VALID-optionSchema-${stamp}`
      for (const legacyKey of ['optionSchema', 'option_schema'] as const) {
        const res = await apiRequest(request, 'PUT', '/api/catalog/products', {
          token: adminToken,
          data: {
            id: targetId,
            title: `SHOULD-NOT-SAVE-${legacyKey}-${stamp}`,
            metadata: {
              [legacyKey]: [
                {
                  title: 'Size',
                  values: [{ label: redosTitle }],
                },
              ],
            },
          },
        })
        expect(res.status(), `PUT with 32k dashes in metadata.${legacyKey} must return 400`).toBe(400)
        const body = await readJsonSafe<CrudValidationErrorResponse>(res)
        expect(body?.details).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ['metadata', legacyKey, 0, 'values', 0, 'label'],
              message: 'Option value label must be at most 255 characters.',
            }),
          ]),
        )
        const stillOriginal = await listProductsBySearch(request, adminToken, originalTitle)
        expect(stillOriginal.some((row) => row.id === targetId && row.title === originalTitle)).toBe(true)
      }

      // Valid legacy PUT succeeds
      const updatedTitle = `QA-13925-UPDATED-${stamp}`
      const validPutRes = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token: adminToken,
        data: {
          id: targetId,
          title: updatedTitle,
          metadata: {
            option_schema: [{ title: 'Finish', values: [{ label: 'Matte Black' }] }],
          },
        },
      })
      expect(validPutRes.ok(), `Valid legacy PUT must succeed: ${validPutRes.status()}`).toBe(true)
      const afterUpdate = await listProductsBySearch(request, adminToken, updatedTitle)
      expect(afterUpdate.some((row) => row.id === targetId)).toBe(true)

      // 4. POST /api/catalog/products/bulk-create rejects oversized legacy rows before queueing
      for (const legacyKey of ['optionSchema', 'option_schema'] as const) {
        const rejectedBulkTitle = `QA-13925-BULK-REJECT-${legacyKey}-${stamp}`
        const res = await apiRequest(request, 'POST', '/api/catalog/products/bulk-create', {
          token: adminToken,
          data: {
            items: [
              {
                title: rejectedBulkTitle,
                metadata: {
                  [legacyKey]: [{ title: redosTitle, values: [] }],
                },
              },
            ],
          },
        })
        expect(res.status(), `bulk-create with 32k dashes in metadata.${legacyKey} must return 400`).toBe(400)
        const body = await readJsonSafe<BulkCreateErrorResponse>(res)
        expect(body?.ok).toBe(false)
        expect(body?.progressJobId).toBeNull()
        expect(body?.errors).toEqual(
          expect.arrayContaining([
            {
              path: `items.0.metadata.${legacyKey}.0.title`,
              message: 'Option title must be at most 255 characters.',
            },
          ]),
        )
        const persisted = await listProductsBySearch(request, adminToken, rejectedBulkTitle)
        expect(persisted, `Rejected bulk row ${rejectedBulkTitle} must not be persisted`).toHaveLength(0)
      }

      // 5. Bulk-create valid legacy controls + worker failure handling for a rejected row
      const bulkPrefix = `QA-13925-BULK-OK-${stamp}`
      const duplicateSku = `QA-13925-DUP-${stamp}`
      const enqueueRes = await apiRequest(request, 'POST', '/api/catalog/products/bulk-create', {
        token: adminToken,
        data: {
          items: [
            {
              title: `${bulkPrefix}-camel`,
              sku: duplicateSku,
              metadata: {
                optionSchema: [{ title: 'Material', values: [{ label: 'Oak Wood' }] }],
              },
            },
            {
              title: `${bulkPrefix}-snake`,
              sku: `QA-13925-SNK-${stamp}`,
              metadata: {
                option_schema: [{ title: 'Edition', values: [{ label: 'a---b' }] }],
              },
            },
            {
              // Collides with row 0's SKU inside the batch — worker must record failure without failing the job.
              title: `${bulkPrefix}-dup-fail`,
              sku: duplicateSku,
              metadata: {
                optionSchema: [{ title: 'Color', values: [{ label: 'Red' }] }],
              },
            },
          ],
        },
      })
      expect(enqueueRes.status(), `Valid bulk-create batch must return 202`).toBe(202)
      const enqueueBody = await readJsonSafe<{ ok?: boolean; progressJobId?: string }>(enqueueRes)
      expect(enqueueBody?.ok).toBe(true)
      const progressJobId = expectId(enqueueBody?.progressJobId, 'bulk-create progressJobId')

      const { job: finalJob, drained } = await waitForProgressJob(request, adminToken, progressJobId)
      expect(finalJob.status, `progress job status (drained ${drained}): ${JSON.stringify(finalJob)}`).toBe('completed')
      const summary = finalJob.resultSummary as {
        createdCount?: number
        failedCount?: number
        createdIds?: string[]
        failedItems?: Array<{ index: number; code?: string; message: string }>
      } | undefined
      const summaryCtx = `bulk-create summary (drained ${drained}): ${JSON.stringify(summary)}`
      expect(summary?.createdCount, summaryCtx).toBe(2)
      expect(summary?.failedCount, summaryCtx).toBe(1)
      expect(summary?.failedItems?.[0]?.index, summaryCtx).toBe(2)
      expect(summary?.failedItems?.[0]?.message, summaryCtx).toContain('SKU already exists')
      for (const createdId of summary?.createdIds ?? []) {
        defaultOrgProductIds.push(createdId)
      }

      const listedBulk = await listProductsBySearch(request, adminToken, bulkPrefix)
      const listedBulkIds = new Set(listedBulk.map((row) => String(row.id)))
      for (const createdId of summary?.createdIds ?? []) {
        expect(listedBulkIds.has(createdId), `Bulk-created legacy product ${createdId} must exist`).toBe(true)
      }

      // 6. Wrong-scope and missing-permission denial across create, update, and bulk-create
      orgAId = await createOrganizationFixture(request, superadminToken, { name: `QA 13925 Org A ${stamp}`, tenantId })
      orgBId = await createOrganizationFixture(request, superadminToken, { name: `QA 13925 Org B ${stamp}`, tenantId })

      const orgBTitle = `QA-13925-ORGB-${stamp}`
      const orgBCreateRes = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products', {
        token: adminToken,
        selectedOrgId: orgBId,
        data: { title: orgBTitle },
      })
      expect(orgBCreateRes.status()).toBe(201)
      orgBProductId = expectId((await readJsonSafe<{ id?: string }>(orgBCreateRes))?.id, 'org B product id')

      viewerOnlyRoleId = await createRoleFixture(request, superadminToken, { name: `QA 13925 Viewer ${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: viewerOnlyRoleId,
        features: ['catalog.products.view'],
        organizations: [orgAId],
      })
      const viewerEmail = `qa-13925-viewer-${stamp}@test.invalid`
      viewerOnlyUserId = await createUserFixture(request, superadminToken, {
        email: viewerEmail,
        password,
        organizationId: orgAId,
        roles: [viewerOnlyRoleId],
      })
      const viewerToken = await getAuthToken(request, viewerEmail, password)

      const deniedPost = await apiRequest(request, 'POST', '/api/catalog/products', {
        token: viewerToken,
        data: { title: `QA-13925-DENIED-POST-${stamp}`, metadata: { optionSchema: [{ title: 'Color', values: [] }] } },
      })
      expect(deniedPost.status(), 'POST without catalog.products.manage must return 403').toBe(403)

      const deniedPut = await apiRequest(request, 'PUT', '/api/catalog/products', {
        token: viewerToken,
        data: { id: orgBProductId, title: `QA-13925-DENIED-PUT-${stamp}` },
      })
      expect(deniedPut.status(), 'PUT without catalog.products.manage must return 403').toBe(403)

      const deniedBulk = await apiRequest(request, 'POST', '/api/catalog/products/bulk-create', {
        token: viewerToken,
        data: { items: [{ title: `QA-13925-DENIED-BULK-${stamp}` }] },
      })
      expect(deniedBulk.status(), 'bulk-create without catalog.products.manage must return 403').toBe(403)

      orgAManagerRoleId = await createRoleFixture(request, superadminToken, { name: `QA 13925 OrgA Mgr ${stamp}`, tenantId })
      await setRoleAclFeatures(request, superadminToken, {
        roleId: orgAManagerRoleId,
        features: ['catalog.products.view', 'catalog.products.manage'],
        organizations: [orgAId],
      })
      const orgAManagerEmail = `qa-13925-orgamgr-${stamp}@test.invalid`
      orgAManagerUserId = await createUserFixture(request, superadminToken, {
        email: orgAManagerEmail,
        password,
        organizationId: orgAId,
        roles: [orgAManagerRoleId],
      })
      const orgAManagerToken = await getAuthToken(request, orgAManagerEmail, password)

      const crossOrgPut = await apiRequestWithSelectedOrg(request, 'PUT', '/api/catalog/products', {
        token: orgAManagerToken,
        selectedOrgId: orgBId,
        data: {
          id: orgBProductId,
          title: `QA-13925-CROSSORG-HACK-${stamp}`,
          metadata: { optionSchema: [{ title: 'Color', values: [{ label: 'Green' }] }] },
        },
      })
      expect(crossOrgPut.ok(), `Cross-org PUT must be rejected (got ${crossOrgPut.status()})`).toBe(false)
      expect([403, 404, 422]).toContain(crossOrgPut.status())

      const crossOrgBulk = await apiRequestWithSelectedOrg(request, 'POST', '/api/catalog/products/bulk-create', {
        token: orgAManagerToken,
        selectedOrgId: orgBId,
        data: {
          items: [
            {
              title: `QA-13925-CROSSORG-BULK-${stamp}`,
              metadata: { optionSchema: [{ title: 'Color', values: [{ label: 'Blue' }] }] },
            },
          ],
        },
      })
      expect(crossOrgBulk.status(), 'Cross-org bulk-create targeting unauthorized org must return 422').toBe(422)

      // Confirm org B product remained untouched
      const orgBCheck = await listProductsBySearch(request, adminToken, orgBTitle, orgBId)
      expect(orgBCheck.some((row) => row.id === orgBProductId && row.title === orgBTitle)).toBe(true)
    } finally {
      for (const productId of defaultOrgProductIds) {
        await deleteCatalogProductIfExists(request, adminToken, productId)
      }
      await deleteProductInOrgIfExists(request, adminToken, orgBId, orgBProductId)
      await deleteUserIfExists(request, superadminToken, viewerOnlyUserId)
      await deleteUserIfExists(request, superadminToken, orgAManagerUserId)
      await deleteRoleIfExists(request, superadminToken, viewerOnlyRoleId)
      await deleteRoleIfExists(request, superadminToken, orgAManagerRoleId)
      await deleteOrganizationIfExists(request, superadminToken, orgAId)
      await deleteOrganizationIfExists(request, superadminToken, orgBId)
    }
  })
})
