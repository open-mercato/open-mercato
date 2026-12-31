import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { expectId, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'

/**
 * TC-DIR-TENANT-PURGE-001: Hard tenant purge API
 *
 * Verifies:
 * 1. The purge route is not served while OM_TENANT_PURGE_API_ENABLED is off (shared instance).
 * 2. A dry run reports the rows of a throwaway tenant without deleting anything.
 * 3. A real purge without a matching confirmation is refused.
 * 4. A confirmed purge removes the tenant and its organization; a second purge reports not found.
 * 5. An admin (non-super-admin) caller is refused.
 */
const unavailableReason = isolatedAppInstanceUnavailableReason()

type PurgeReport = {
  tenantId: string
  dryRun: boolean
  totalRows: number
  tables: Array<{ table: string; rows: number }>
}

async function purge(request: APIRequestContext, baseUrl: string, token: string, data: Record<string, unknown>) {
  return request.post(`${baseUrl}/api/directory/tenants/purge`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    data,
  })
}

function rowsFor(report: PurgeReport, table: string): number {
  return report.tables.find((entry) => entry.table === table)?.rows ?? 0
}

test.describe('TC-DIR-TENANT-PURGE-001: hard tenant purge API', () => {
  test('the purge route is not served while the feature flag is off', async ({ request }) => {
    const superadminToken = await getAuthToken(request, 'superadmin')
    const response = await apiRequest(request, 'POST', '/api/directory/tenants/purge', {
      token: superadminToken,
      data: { tenantId: '00000000-0000-4000-8000-000000000000' },
    })
    expect(response.status()).toBe(404)
  })

  test.describe('with OM_TENANT_PURGE_API_ENABLED', () => {
    test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

    let instance: IsolatedAppInstance | null = null
    const baseUrl = (): string => {
      if (!instance) throw new Error('[internal] tenant-purge app instance is not running')
      return instance.baseUrl
    }

    test.beforeAll(async () => {
      test.setTimeout(240_000)
      instance = await startIsolatedAppInstance({ env: { OM_TENANT_PURGE_API_ENABLED: 'true' } })
    })

    test.afterAll(async () => {
      await instance?.stop()
    })

    test('dry run, confirmation and purge of a throwaway tenant', async ({ request }) => {
      test.setTimeout(120_000)
      const superadminToken = await getAuthToken(request, 'superadmin')
      const stamp = Date.now()
      let tenantId: string | null = null
      let purged = false
      try {
        const tenantResponse = await apiRequest(request, 'POST', '/api/directory/tenants', {
          token: superadminToken,
          data: { name: `QA purge tenant ${stamp}` },
        })
        expect(tenantResponse.status()).toBe(201)
        tenantId = expectId((await readJsonSafe<{ id?: string }>(tenantResponse))?.id, 'tenant id')

        const organizationResponse = await apiRequest(request, 'POST', '/api/directory/organizations', {
          token: superadminToken,
          data: { tenantId, name: `QA purge org ${stamp}` },
        })
        expect(organizationResponse.status()).toBe(201)

        const dryRun = await purge(request, baseUrl(), superadminToken, { tenantId })
        expect(dryRun.status()).toBe(200)
        const dryReport = (await dryRun.json()) as PurgeReport
        expect(dryReport.dryRun).toBe(true)
        expect(rowsFor(dryReport, 'tenants')).toBe(1)
        expect(rowsFor(dryReport, 'organizations')).toBe(1)

        const stillThere = await purge(request, baseUrl(), superadminToken, { tenantId })
        expect(((await stillThere.json()) as PurgeReport).totalRows).toBe(dryReport.totalRows)

        const unconfirmed = await purge(request, baseUrl(), superadminToken, { tenantId, dryRun: false })
        expect(unconfirmed.status()).toBe(422)

        const mismatched = await purge(request, baseUrl(), superadminToken, {
          tenantId,
          dryRun: false,
          confirm: '00000000-0000-4000-8000-000000000000',
        })
        expect(mismatched.status()).toBe(422)

        const executed = await purge(request, baseUrl(), superadminToken, { tenantId, dryRun: false, confirm: tenantId })
        expect(executed.status()).toBe(200)
        const executedReport = (await executed.json()) as PurgeReport
        expect(executedReport.dryRun).toBe(false)
        expect(rowsFor(executedReport, 'tenants')).toBe(1)
        purged = true

        const again = await purge(request, baseUrl(), superadminToken, { tenantId })
        expect(again.status()).toBe(404)
      } finally {
        if (tenantId && !purged) {
          await apiRequest(request, 'DELETE', `/api/directory/tenants?id=${encodeURIComponent(tenantId)}`, {
            token: superadminToken,
          }).catch(() => undefined)
        }
      }
    })

    test('an admin caller is refused', async ({ request }) => {
      const adminToken = await getAuthToken(request, 'admin')
      const response = await purge(request, baseUrl(), adminToken, { tenantId: '00000000-0000-4000-8000-000000000000' })
      expect(response.status()).toBe(403)
    })
  })
})
