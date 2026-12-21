import path from 'node:path'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { createCompanyFixture, deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import {
  apiRequestWithSelectedOrg, createOrganizationFixture, createRoleFixture, createUserFixture,
  deleteOrganizationIfExists, deleteRoleIfExists, deleteUserIfExists, setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'

export const integrationMeta = {
  dependsOnModules: ['eudr', 'customers', 'progress', 'auth', 'directory'],
}

const PLOTS_PATH = '/api/eudr/plots'
const PLOTS_IMPORT_PATH = '/api/eudr/plots/import'
const CUSTOMERS_COMPANIES_PATH = '/api/customers/companies'
const QUEUE_NAME = 'eudr-plot-import'
const POLL_INTERVAL_MS = 200
const POLL_TIMEOUT_MS = 30_000

const TEST_APP_ROOT = process.env.OM_TEST_APP_ROOT?.trim()
const APP_ROOT = TEST_APP_ROOT ? path.resolve(TEST_APP_ROOT) : path.resolve(process.cwd(), 'apps/mercato')
const APP_QUEUE_BASE_DIR = path.resolve(APP_ROOT, '.mercato/queue')

if (!TEST_APP_ROOT) {
  process.env.QUEUE_BASE_DIR = APP_QUEUE_BASE_DIR
}

type PlotRow = {
  id: string
  name?: string | null
}

type ImportResultSummary = {
  created?: number
  failed?: Array<{ index?: number; name?: string; errorKey?: string }>
}

function pointFeature(name: string, lonOffset = 0, area: number | undefined = 2) {
  return {
    type: 'Feature',
    properties: {
      name,
      ...(area !== undefined ? { Area: area } : {}),
    },
    geometry: {
      type: 'Point',
      coordinates: [-3.9876543 + lonOffset, 5.1234567],
    },
  }
}

function unclosedPolygonFeature(name: string) {
  return {
    type: 'Feature',
    properties: { name },
    geometry: {
      type: 'Polygon',
      coordinates: [[
        [-3.9921644, 5.1189651],
        [-3.9831442, 5.1189651],
        [-3.9831442, 5.1279483],
        [-3.9921644, 5.1279483],
      ]],
    },
  }
}

async function waitForProgressJob(
  request: APIRequestContext,
  token: string,
  jobId: string,
  selectedOrgId?: string,
): Promise<{ job: Record<string, unknown>; drained: number }> {
  const drained = await drainIntegrationQueue(QUEUE_NAME, { appRoot: APP_ROOT })
  const deadline = Date.now() + POLL_TIMEOUT_MS
  let last: Record<string, unknown> | null = null
  while (Date.now() < deadline) {
    const response = selectedOrgId
      ? await apiRequestWithSelectedOrg(request, 'GET', `${PLOTS_IMPORT_PATH}/${jobId}`, { token, selectedOrgId })
      : await apiRequest(request, 'GET', `/api/progress/jobs/${jobId}`, { token })
    if (response.ok()) {
      const body = (await response.json()) as Record<string, unknown>
      last = body
      const status = body.status as string | undefined
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        return { job: body, drained }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  throw new Error(
    `Progress job ${jobId} did not finish within ${POLL_TIMEOUT_MS}ms (drained ${drained}, last status: ${JSON.stringify(last)})`,
  )
}

async function listPlotsBySupplier(
  request: APIRequestContext,
  token: string,
  supplierEntityId: string,
): Promise<PlotRow[]> {
  const response = await apiRequest(
    request,
    'GET',
    `${PLOTS_PATH}?supplierEntityId=${encodeURIComponent(supplierEntityId)}&pageSize=100`,
    { token },
  )
  expect(response.status(), `GET plots by supplier should return 200: ${response.status()}`).toBe(200)
  const body = await readJsonSafe<{ items?: PlotRow[] }>(response)
  return body?.items ?? []
}

async function deletePlotIfExists(
  request: APIRequestContext,
  token: string,
  id: string,
): Promise<void> {
  await apiRequest(request, 'DELETE', `${PLOTS_PATH}?id=${encodeURIComponent(id)}`, { token }).catch(() => undefined)
}

/**
 * TC-EUDR-024: Background GeoJSON plot import job.
 */
test.describe('TC-EUDR-024: EUDR plot import background job', () => {
  test('queues opt-in imports and preserves legacy results for large batches', async ({ request }) => {
    test.slow()

    const stamp = `${Date.now()}-${randomUUID()}`
    const adminToken = await getAuthToken(request, 'admin')
    const employeeToken = await getAuthToken(request, 'employee')
    let supplierId: string | null = null

    try {
      supplierId = await createCompanyFixture(request, adminToken, `TC-EUDR-024 Supplier ${stamp}`)

      const unauthenticated = await request.post(PLOTS_IMPORT_PATH, {
        data: {
          supplierEntityId: supplierId,
          defaultCountry: 'CI',
          async: true,
          featureCollection: { type: 'FeatureCollection', features: [pointFeature(`Unauth ${stamp}`)] },
        },
      })
      expect(unauthenticated.status()).toBe(401)

      const forbidden = await apiRequest(request, 'POST', PLOTS_IMPORT_PATH, {
        token: employeeToken,
        data: {
          supplierEntityId: supplierId,
          defaultCountry: 'CI',
          async: true,
          featureCollection: { type: 'FeatureCollection', features: [pointFeature(`Forbidden ${stamp}`)] },
        },
      })
      expect(forbidden.status()).toBe(403)

      // 1. Explicit async=true on a small collection
      const explicitAsyncResponse = await apiRequest(request, 'POST', PLOTS_IMPORT_PATH, {
        token: adminToken,
        data: {
          supplierEntityId: supplierId,
          defaultCountry: 'CI',
          async: true,
          featureCollection: {
            type: 'FeatureCollection',
            features: [
              pointFeature(`TC-EUDR-024 Async A ${stamp}`, 0.001, 2),
              pointFeature(`TC-EUDR-024 Async B ${stamp}`, 0.002, 3),
              unclosedPolygonFeature(`TC-EUDR-024 Async Broken ${stamp}`),
            ],
          },
        },
      })
      expect(explicitAsyncResponse.status(), `async=true import status: ${explicitAsyncResponse.status()}`).toBe(202)
      const explicitBody = await readJsonSafe<{ ok?: boolean; progressJobId?: string }>(explicitAsyncResponse)
      expect(explicitBody?.ok).toBe(true)
      expect(typeof explicitBody?.progressJobId).toBe('string')

      const { job: explicitJob, drained: explicitDrained } = await waitForProgressJob(
        request,
        adminToken,
        explicitBody!.progressJobId!,
      )
      expect(explicitJob.status, `explicit async job (drained ${explicitDrained}): ${JSON.stringify(explicitJob)}`).toBe('completed')
      const explicitSummary = explicitJob.resultSummary as ImportResultSummary | undefined
      expect(explicitSummary?.created).toBe(2)
      expect(explicitSummary?.failed).toHaveLength(1)
      expect(explicitSummary?.failed?.[0]?.index).toBe(2)

      // EUDR-owned status route (avoids coupling PlotImportDialog to /api/progress/jobs/*)
      const statusResponse = await apiRequest(
        request,
        'GET',
        `${PLOTS_IMPORT_PATH}/${explicitBody!.progressJobId!}`,
        { token: adminToken },
      )
      expect(statusResponse.status(), 'GET /api/eudr/plots/import/[jobId] status').toBe(200)
      const statusBody = await readJsonSafe<{ status?: string; resultSummary?: ImportResultSummary }>(statusResponse)
      expect(statusBody?.status).toBe('completed')
      expect(statusBody?.resultSummary?.created).toBe(2)
      expect(statusBody?.resultSummary?.failed?.[0]?.index).toBe(2)

      const missingJobResponse = await apiRequest(
        request,
        'GET',
        `${PLOTS_IMPORT_PATH}/${randomUUID()}`,
        { token: adminToken },
      )
      expect(missingJobResponse.status(), 'unknown jobId should return 404').toBe(404)

      const employeeStatusResponse = await apiRequest(
        request,
        'GET',
        `${PLOTS_IMPORT_PATH}/${explicitBody!.progressJobId!}`,
        { token: employeeToken },
      )
      expect(employeeStatusResponse.status(), 'employee without eudr.plots.manage should get 403').toBe(403)

      const overThresholdFeatures = [
        ...Array.from({ length: 25 }, (_, idx) => pointFeature(`TC-EUDR-024 Batch ${idx + 1} ${stamp}`, idx * 0.0005, 1.5)),
        unclosedPolygonFeature(`TC-EUDR-024 Batch Broken ${stamp}`),
      ]

      const legacyResponse = await apiRequest(request, 'POST', PLOTS_IMPORT_PATH, {
        token: adminToken,
        data: {
          supplierEntityId: supplierId,
          defaultCountry: 'CI',
          featureCollection: { type: 'FeatureCollection', features: overThresholdFeatures },
        },
      })
      expect(legacyResponse.status()).toBe(200)
      expect(await readJsonSafe<ImportResultSummary>(legacyResponse)).toMatchObject({
        created: 25, failed: [{ index: 25 }],
      })

      const importedPlots = await listPlotsBySupplier(request, adminToken, supplierId)
      const matchingPlots = importedPlots.filter((row) => row.name?.includes(stamp))
      expect(matchingPlots).toHaveLength(27)
    } finally {
      if (supplierId) {
        const plots = await listPlotsBySupplier(request, adminToken, supplierId).catch(() => [])
        for (const plot of plots) {
          await deletePlotIfExists(request, adminToken, plot.id)
        }
        await deleteEntityIfExists(request, adminToken, CUSTOMERS_COMPANIES_PATH, supplierId)
      }
    }
  })

  test('writes only to the selected organization and hides the job in the home organization', async ({ request }) => {
    test.slow()
    const admin = await getAuthToken(request, 'superadmin')
    const { tenantId } = getTokenScope(await getAuthToken(request, 'admin'))
    const stamp = randomUUID()
    const organizations: string[] = []
    let roleId: string | null = null
    let userId: string | null = null
    let supplierId: string | null = null
    try {
      const home = await createOrganizationFixture(request, admin, { name: `Home ${stamp}`, tenantId })
      organizations.push(home)
      const target = await createOrganizationFixture(request, admin, { name: `Import ${stamp}`, tenantId })
      organizations.push(target)
      roleId = await createRoleFixture(request, admin, { name: `plots-${stamp}`, tenantId })
      await setRoleAclFeatures(request, admin, {
        roleId, features: ['eudr.plots.manage', 'eudr.plots.view'], organizations,
      })
      const email = `plots-${stamp}@example.test`
      const password = `Aa1!${randomUUID()}`
      userId = await createUserFixture(request, admin, { email, password, organizationId: home, roles: [roleId] })
      const token = await getAuthToken(request, email, password)
      expect(getTokenScope(token).organizationId).toBe(home)
      const company = await apiRequestWithSelectedOrg(request, 'POST', CUSTOMERS_COMPANIES_PATH, {
        token: admin, selectedOrgId: target, data: { displayName: `Supplier ${stamp}` },
      })
      expect(company.status()).toBe(201)
      const supplier = await readJsonSafe<{ entityId?: string; id?: string }>(company)
      supplierId = expectId(supplier?.entityId ?? supplier?.id, 'Supplier id')
      const start = await apiRequestWithSelectedOrg(request, 'POST', PLOTS_IMPORT_PATH, {
        token, selectedOrgId: target,
        data: {
          supplierEntityId: supplierId, defaultCountry: 'CI', async: true,
          featureCollection: { type: 'FeatureCollection', features: [pointFeature(stamp)] },
        },
      })
      expect(start.status()).toBe(202)
      const jobId = expectId((await readJsonSafe<{ progressJobId?: string }>(start))?.progressJobId, 'Import job id')
      const { job } = await waitForProgressJob(request, token, jobId, target)
      expect(job).toMatchObject({ status: 'completed', resultSummary: { created: 1, failed: [] } })
      const foreign = await apiRequestWithSelectedOrg(request, 'GET', `${PLOTS_IMPORT_PATH}/${jobId}`, {
        token, selectedOrgId: home,
      })
      expect(foreign.status()).toBe(404)
      for (const selectedOrgId of organizations) {
        const response = await apiRequestWithSelectedOrg(request, 'GET', `${PLOTS_PATH}?supplierEntityId=${supplierId}`, {
          token, selectedOrgId,
        })
        expect(response.status()).toBe(200)
        const rows = await readJsonSafe<{ items: PlotRow[] }>(response)
        expect(rows?.items.map(row => row.name)).toEqual(selectedOrgId === target ? [stamp] : [])
      }
    } finally {
      if (supplierId) {
        for (const selectedOrgId of organizations) {
          const scope = { token: admin, selectedOrgId }
          const response = await apiRequestWithSelectedOrg(request, 'GET', `${PLOTS_PATH}?supplierEntityId=${supplierId}`, scope)
          const rows = await readJsonSafe<{ items: PlotRow[] }>(response)
          for (const row of rows?.items ?? []) {
            await apiRequestWithSelectedOrg(request, 'DELETE', `${PLOTS_PATH}?id=${row.id}`, scope)
          }
        }
        await apiRequestWithSelectedOrg(request, 'DELETE', `${CUSTOMERS_COMPANIES_PATH}?id=${supplierId}`, {
          token: admin, selectedOrgId: organizations[1],
        })
      }
      await deleteUserIfExists(request, admin, userId)
      await deleteRoleIfExists(request, admin, roleId)
      for (const organization of organizations) await deleteOrganizationIfExists(request, admin, organization)
    }
  })
})
