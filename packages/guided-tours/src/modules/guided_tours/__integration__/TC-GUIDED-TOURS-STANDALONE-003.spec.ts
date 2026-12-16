import { randomUUID } from 'node:crypto'
import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  TOUR_ID,
  instanceApiRequest,
  openStandaloneToggle,
  readGuidedToursConfig,
  type StandaloneToggleHandle,
  type TourListItem,
  type TourState,
} from './helpers/standaloneToggle'

/**
 * TC-GUIDED-TOURS-STANDALONE-003: multi-organization isolation for non-superadmin guided tour progress.
 * Issue: #12730
 */

const PASSWORD = 'StrongSecret123!'
const STATE_PATH = `/api/guided_tours/states/${encodeURIComponent(TOUR_ID)}`
const unavailableReason = isolatedAppInstanceUnavailableReason()

type AuditActionLogItem = {
  id: string
  actorUserId: string | null
  organizationId: string | null
  snapshotAfter?: {
    organizationId?: string
    stepKey?: string | null
    tourId?: string
  } | null
}

function orgHeaders(organizationId: string) {
  return { Cookie: `om_selected_org=${organizationId}` }
}

test.describe('TC-GUIDED-TOURS-STANDALONE-003: guided tours organization scope for non-superadmin', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)

  let instance: IsolatedAppInstance | null = null
  let apiContext: APIRequestContext | null = null

  const baseUrl = (): string => {
    if (!instance) throw new Error('[internal] isolated guided-tours app instance is not running')
    return instance.baseUrl
  }

  const api = (): APIRequestContext => {
    if (!apiContext) throw new Error('[internal] isolated guided-tours APIRequestContext is not initialized')
    return apiContext
  }

  test.beforeAll(async () => {
    test.setTimeout(240_000)
    const startedAt = Date.now()
    instance = await startIsolatedAppInstance({
      env: { GUIDED_TOUR_ENABLED: 'true' },
    })
    console.log(`[TC-GUIDED-TOURS-STANDALONE-003] isolated instance ready in ${Date.now() - startedAt}ms at ${instance.baseUrl}`)
    apiContext = await playwrightRequest.newContext({ baseURL: instance.baseUrl })
  })

  test.afterAll(async () => {
    try {
      await apiContext?.dispose()
    } finally {
      await instance?.stop()
    }
  })

  test('isolates tour progress per selected organization for a non-superadmin admin', async ({ request }) => {
    const adminToken = await getAuthToken(request, 'admin')
    const config = await readGuidedToursConfig(api(), adminToken, baseUrl())
    expect(config?.enabled, 'Isolated instance should have GUIDED_TOUR_ENABLED=true').toBe(true)

    const toggle: StandaloneToggleHandle | null = await openStandaloneToggle(api(), adminToken, baseUrl())
    if (!toggle) {
      throw new Error('[internal] The guided_tours.standalone feature toggle is not seeded for this tenant')
    }

    const superadminToken = await getAuthToken(request, 'superadmin')
    const { tenantId, organizationId: homeOrgId } = getTokenContext(adminToken)
    const suffix = randomUUID()
    const roleName = `gt_multi_org_${suffix}`
    const email = `gt-multi-org-${suffix}@example.com`

    let otherOrgId: string | null = null
    let roleId: string | null = null
    let userId: string | null = null

    try {
      expect(await toggle.set(true)).toBe(true)

      otherOrgId = await createOrganizationFixture(request, superadminToken, {
        name: `gt-org-b-${suffix}`,
        tenantId,
      })
      roleId = await createRoleFixture(request, superadminToken, {
        name: roleName,
        tenantId,
      })
      await setRoleAclFeatures(request, superadminToken, {
        roleId,
        features: ['guided_tours.view', 'workflows.definitions.view', 'workflows.instances.create'],
        organizations: [homeOrgId, otherOrgId],
      })
      userId = await createUserFixture(request, superadminToken, {
        email,
        password: PASSWORD,
        organizationId: homeOrgId,
        roles: [roleId],
      })
      const userToken = await getAuthToken(request, email, PASSWORD)

      // 1. Save progress in home organization A
      const saveOrgA = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
        token: userToken,
        headers: orgHeaders(homeOrgId),
        data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
        baseUrl: baseUrl(),
      })
      expect(saveOrgA.status()).toBe(200)
      const savedOrgABody = await readJsonSafe<{ state: TourState }>(saveOrgA)
      expect(savedOrgABody?.state.stepKey).toBe('pick-definition')

      const listOrgA = await instanceApiRequest(api(), 'GET', '/api/guided_tours/tours', {
        token: userToken,
        headers: orgHeaders(homeOrgId),
        baseUrl: baseUrl(),
      })
      expect(listOrgA.status()).toBe(200)
      const listOrgABody = await readJsonSafe<{ items?: TourListItem[] }>(listOrgA)
      const tourInA = listOrgABody?.items?.find((item) => item.id === TOUR_ID)
      expect(tourInA?.state?.stepKey).toBe('pick-definition')

      // 2. Switch to organization B: progress must be empty (null)
      const listOrgB = await instanceApiRequest(api(), 'GET', '/api/guided_tours/tours', {
        token: userToken,
        headers: orgHeaders(otherOrgId),
        baseUrl: baseUrl(),
      })
      expect(listOrgB.status()).toBe(200)
      const listOrgBBody = await readJsonSafe<{ items?: TourListItem[] }>(listOrgB)
      const tourInB = listOrgBBody?.items?.find((item) => item.id === TOUR_ID)
      expect(tourInB).toBeDefined()
      expect(tourInB?.state).toBeNull()

      // 3. Save different progress in organization B
      const saveOrgB = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
        token: userToken,
        headers: orgHeaders(otherOrgId),
        data: { tourVersion: 1, status: 'in_progress', stepKey: 'review-steps' },
        baseUrl: baseUrl(),
      })
      expect(saveOrgB.status()).toBe(200)
      const savedOrgBBody = await readJsonSafe<{ state: TourState }>(saveOrgB)
      expect(savedOrgBBody?.state.stepKey).toBe('review-steps')

      const listOrgBAfter = await instanceApiRequest(api(), 'GET', '/api/guided_tours/tours', {
        token: userToken,
        headers: orgHeaders(otherOrgId),
        baseUrl: baseUrl(),
      })
      expect(listOrgBAfter.status()).toBe(200)
      const listOrgBAfterBody = await readJsonSafe<{ items?: TourListItem[] }>(listOrgBAfter)
      expect(listOrgBAfterBody?.items?.find((item) => item.id === TOUR_ID)?.state?.stepKey).toBe('review-steps')

      // 4. Verify organization A progress was not overwritten
      const listOrgAAfter = await instanceApiRequest(api(), 'GET', '/api/guided_tours/tours', {
        token: userToken,
        headers: orgHeaders(homeOrgId),
        baseUrl: baseUrl(),
      })
      expect(listOrgAAfter.status()).toBe(200)
      const listOrgAAfterBody = await readJsonSafe<{ items?: TourListItem[] }>(listOrgAAfter)
      expect(listOrgAAfterBody?.items?.find((item) => item.id === TOUR_ID)?.state?.stepKey).toBe('pick-definition')

      // 5. Assert persisted record organizationId via audit action logs for organization B
      const auditOrgB = await instanceApiRequest(
        api(),
        'GET',
        '/api/audit_logs/audit-logs/actions?resourceKind=guided_tours.tour_state&pageSize=50',
        {
          token: superadminToken,
          headers: { Cookie: `om_selected_tenant=${tenantId}; om_selected_org=${otherOrgId}` },
          baseUrl: baseUrl(),
        },
      )
      expect(auditOrgB.status()).toBe(200)
      const auditOrgBBody = await readJsonSafe<{ items?: AuditActionLogItem[] }>(auditOrgB)
      const recordInB = auditOrgBBody?.items?.find(
        (item) => item.actorUserId === userId && item.snapshotAfter?.stepKey === 'review-steps',
      )
      expect(recordInB).toBeDefined()
      expect(recordInB?.organizationId).toBe(otherOrgId)
      expect(recordInB?.snapshotAfter?.organizationId).toBe(otherOrgId)
    } finally {
      await deleteUserIfExists(request, superadminToken, userId)
      await deleteRoleIfExists(request, superadminToken, roleId)
      await deleteOrganizationIfExists(request, superadminToken, otherOrgId)
      await toggle.restore()
    }
  })
})
