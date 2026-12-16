import { expect, request as playwrightRequest, test, type APIRequestContext } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  isolatedAppInstanceUnavailableReason,
  startIsolatedAppInstance,
  type IsolatedAppInstance,
} from '@open-mercato/core/helpers/integration/appInstance'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { getTokenContext, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  OPTIMISTIC_LOCK_HEADER,
  TOUR_ID,
  instanceApiRequest,
  listTours,
  openStandaloneToggle,
  readGuidedToursConfig,
  type StandaloneToggleHandle,
  type TourState,
} from './helpers/standaloneToggle'

/**
 * TC-GUIDED-TOURS-STANDALONE-001: standalone guided tours API (config, tours list, state upsert).
 * Source spec: .ai/specs/2026-12-10-guided-tours-module.md (Integration test coverage, standalone API).
 *
 * Environment: starts a dedicated isolated app instance with GUIDED_TOUR_ENABLED=true in the
 * ephemeral integration runtime (skipped only outside ephemeral). The test enables the
 * `guided_tours.standalone` tenant toggle through the feature_toggles overrides API and restores
 * the original state in `afterAll`.
 */

const PASSWORD = 'StrongSecret123!'
const STATE_PATH = `/api/guided_tours/states/${encodeURIComponent(TOUR_ID)}`
const STALE_UPDATED_AT = '2000-01-01T00:00:00.000Z'
const unavailableReason = isolatedAppInstanceUnavailableReason()

test.describe('TC-GUIDED-TOURS-STANDALONE-001: standalone guided tours API', () => {
  test.skip(unavailableReason !== null, `Dedicated app instance ${unavailableReason}`)
  test.describe.configure({ mode: 'serial' })

  let instance: IsolatedAppInstance | null = null
  let apiContext: APIRequestContext | null = null
  let adminToken = ''
  let toggle: StandaloneToggleHandle | null = null
  const roleIds: string[] = []
  const userIds: string[] = []

  async function createUser(
    request: Parameters<typeof getAuthToken>[0],
    label: string,
    input: { roles: string[] },
  ): Promise<{ id: string; token: string }> {
    const { organizationId } = getTokenContext(adminToken)
    const email = `gt-standalone-${label}-${Date.now()}@example.com`
    const id = await createUserFixture(request, adminToken, {
      email,
      password: PASSWORD,
      organizationId,
      roles: input.roles,
    })
    userIds.push(id)
    return { id, token: await getAuthToken(request, email, PASSWORD) }
  }

  const baseUrl = (): string => {
    if (!instance) throw new Error('[internal] isolated guided-tours app instance is not running')
    return instance.baseUrl
  }

  const api = (): APIRequestContext => {
    if (!apiContext) throw new Error('[internal] isolated guided-tours APIRequestContext is not initialized')
    return apiContext
  }

  test.beforeAll(async ({ request }) => {
    test.setTimeout(240_000)
    const startedAt = Date.now()
    instance = await startIsolatedAppInstance({
      env: { GUIDED_TOUR_ENABLED: 'true' },
    })
    console.log(`[TC-GUIDED-TOURS-STANDALONE-001] isolated instance ready in ${Date.now() - startedAt}ms at ${instance.baseUrl}`)
    apiContext = await playwrightRequest.newContext({ baseURL: instance.baseUrl })
    adminToken = await getAuthToken(request, 'admin')
    const config = await readGuidedToursConfig(apiContext, adminToken, instance.baseUrl)
    expect(config?.enabled, 'Isolated instance should have GUIDED_TOUR_ENABLED=true').toBe(true)
    toggle = await openStandaloneToggle(apiContext, adminToken, instance.baseUrl)
    if (!toggle) {
      throw new Error('[internal] The guided_tours.standalone feature toggle is not seeded for this tenant')
    }
  })

  test.afterAll(async ({ request }) => {
    try {
      for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId)
      for (const roleId of roleIds) await deleteRoleIfExists(request, adminToken, roleId)
      await toggle?.restore()
    } finally {
      await apiContext?.dispose()
      await instance?.stop()
    }
  })

  test('toggle off hides the tours list and the standalone config flag', async () => {
    expect(await toggle?.set(false)).toBe(true)
    expect((await listTours(api(), adminToken, baseUrl())).status).toBe(404)
    const config = await readGuidedToursConfig(api(), adminToken, baseUrl())
    expect(config?.standalone.enabled).toBe(false)
    const put = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: adminToken,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
      baseUrl: baseUrl(),
    })
    expect(put.status()).toBe(404)
  })

  test('toggle on lists workflows.first-run for an admin with its steps', async () => {
    expect(await toggle?.set(true)).toBe(true)
    expect((await readGuidedToursConfig(api(), adminToken, baseUrl()))?.standalone.enabled).toBe(true)
    const { status, items } = await listTours(api(), adminToken, baseUrl())
    expect(status).toBe(200)
    const tour = items.find((item) => item.id === TOUR_ID)
    expect(tour).toBeDefined()
    expect(tour?.version).toBe(1)
    expect(tour?.steps.map((step) => step.key)).toEqual([
      'pick-definition',
      'review-steps',
      'start-instance',
      'follow-instance',
    ])
  })

  test('a user lacking workflows.instances.create does not see the tour', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const roleName = `gt_restricted_${Date.now()}`
    const roleId = await createRoleFixture(request, adminToken, { name: roleName })
    roleIds.push(roleId)
    await setRoleAclFeatures(request, adminToken, {
      roleId,
      features: ['guided_tours.view', 'workflows.definitions.view'],
    })
    const restricted = await createUser(request, 'restricted', { roles: [roleName] })
    const { status, items } = await listTours(api(), restricted.token, baseUrl())
    expect(status).toBe(200)
    expect(items.find((item) => item.id === TOUR_ID)).toBeUndefined()
  })

  test('PUT upserts progress and returns the state with updatedAt', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const user = await createUser(request, 'upsert', { roles: ['admin'] })
    const first = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: user.token,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
      baseUrl: baseUrl(),
    })
    expect(first.status()).toBe(200)
    const firstBody = await readJsonSafe<{ state: TourState }>(first)
    expect(firstBody?.state).toMatchObject({
      tourId: TOUR_ID,
      tourVersion: 1,
      status: 'in_progress',
      stepKey: 'pick-definition',
    })
    expect(typeof firstBody?.state.updatedAt).toBe('string')

    const second = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: user.token,
      headers: { [OPTIMISTIC_LOCK_HEADER]: firstBody?.state.updatedAt ?? '' },
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'review-steps' },
      baseUrl: baseUrl(),
    })
    expect(second.status()).toBe(200)
    const secondBody = await readJsonSafe<{ state: TourState }>(second)
    expect(secondBody?.state.stepKey).toBe('review-steps')

    const listed = (await listTours(api(), user.token, baseUrl())).items.find((item) => item.id === TOUR_ID)
    expect(listed?.state).toMatchObject({ status: 'in_progress', stepKey: 'review-steps' })
  })

  test('a stale optimistic lock header yields 409 optimistic_lock_conflict', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const user = await createUser(request, 'stale', { roles: ['admin'] })
    const created = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: user.token,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
      baseUrl: baseUrl(),
    })
    expect(created.status()).toBe(200)
    const stale = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: user.token,
      headers: { [OPTIMISTIC_LOCK_HEADER]: STALE_UPDATED_AT },
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'review-steps' },
      baseUrl: baseUrl(),
    })
    expect(stale.status()).toBe(409)
    const body = await readJsonSafe<{ code?: string }>(stale)
    expect(body?.code).toBe('optimistic_lock_conflict')
  })

  test('unknown tour, unknown version and unknown step are rejected with 422', async () => {
    expect(await toggle?.set(true)).toBe(true)
    const unknownTour = await instanceApiRequest(api(), 'PUT', '/api/guided_tours/states/not.a-real-tour', {
      token: adminToken,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
      baseUrl: baseUrl(),
    })
    expect(unknownTour.status()).toBe(422)
    const unknownVersion = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: adminToken,
      data: { tourVersion: 999, status: 'in_progress', stepKey: 'pick-definition' },
      baseUrl: baseUrl(),
    })
    expect(unknownVersion.status()).toBe(422)
    const unknownStep = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: adminToken,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'no-such-step' },
      baseUrl: baseUrl(),
    })
    expect(unknownStep.status()).toBe(422)
  })

  test('state is per user: a second user sees no state for the same tour', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const owner = await createUser(request, 'owner', { roles: ['admin'] })
    const other = await createUser(request, 'other', { roles: ['admin'] })
    const saved = await instanceApiRequest(api(), 'PUT', STATE_PATH, {
      token: owner.token,
      data: { tourVersion: 1, status: 'completed' },
      baseUrl: baseUrl(),
    })
    expect(saved.status()).toBe(200)
    const ownerTour = (await listTours(api(), owner.token, baseUrl())).items.find((item) => item.id === TOUR_ID)
    expect(ownerTour?.state?.status).toBe('completed')
    const otherTour = (await listTours(api(), other.token, baseUrl())).items.find((item) => item.id === TOUR_ID)
    expect(otherTour).toBeDefined()
    expect(otherTour?.state).toBeNull()
  })
})
