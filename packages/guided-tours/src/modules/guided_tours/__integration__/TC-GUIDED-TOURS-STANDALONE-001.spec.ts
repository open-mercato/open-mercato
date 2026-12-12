import { expect, test } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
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
 * Environment: self-skips unless the module is enabled (GUIDED_TOUR_ENABLED=true) and the
 * `guided_tours.standalone` feature toggle is seeded. The test enables the toggle for the admin's tenant
 * through the feature_toggles overrides API and restores the original state in `afterAll`.
 */

const PASSWORD = 'StrongSecret123!'
const STATE_PATH = `/api/guided_tours/states/${encodeURIComponent(TOUR_ID)}`
const STALE_UPDATED_AT = '2000-01-01T00:00:00.000Z'

test.describe('TC-GUIDED-TOURS-STANDALONE-001: standalone guided tours API', () => {
  test.describe.configure({ mode: 'serial' })

  let adminToken = ''
  let toggle: StandaloneToggleHandle | null = null
  let skipReason: string | null = null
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

  test.beforeAll(async ({ request }) => {
    adminToken = await getAuthToken(request, 'admin')
    const config = await readGuidedToursConfig(request, adminToken)
    if (!config || config.enabled === false) {
      skipReason = 'Guided tours are disabled for this environment. Start the app with GUIDED_TOUR_ENABLED=true.'
      return
    }
    toggle = await openStandaloneToggle(request, adminToken)
    if (!toggle) {
      skipReason = 'The guided_tours.standalone feature toggle is not seeded for this tenant (run the tenant setup again).'
    }
  })

  test.afterAll(async ({ request }) => {
    for (const userId of userIds) await deleteUserIfExists(request, adminToken, userId)
    for (const roleId of roleIds) await deleteRoleIfExists(request, adminToken, roleId)
    await toggle?.restore()
  })

  test.beforeEach(() => {
    test.skip(skipReason !== null, skipReason ?? '')
  })

  test('toggle off hides the tours list and the standalone config flag', async ({ request }) => {
    expect(await toggle?.set(false)).toBe(true)
    expect((await listTours(request, adminToken)).status).toBe(404)
    const config = await readGuidedToursConfig(request, adminToken)
    expect(config?.standalone.enabled).toBe(false)
    const put = await apiRequest(request, 'PUT', STATE_PATH, {
      token: adminToken,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
    })
    expect(put.status()).toBe(404)
  })

  test('toggle on lists workflows.first-run for an admin with its steps', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    expect((await readGuidedToursConfig(request, adminToken))?.standalone.enabled).toBe(true)
    const { status, items } = await listTours(request, adminToken)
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
    const { status, items } = await listTours(request, restricted.token)
    expect(status).toBe(200)
    expect(items.find((item) => item.id === TOUR_ID)).toBeUndefined()
  })

  test('PUT upserts progress and returns the state with updatedAt', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const user = await createUser(request, 'upsert', { roles: ['admin'] })
    const first = await apiRequest(request, 'PUT', STATE_PATH, {
      token: user.token,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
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

    const second = await apiRequest(request, 'PUT', STATE_PATH, {
      token: user.token,
      headers: { [OPTIMISTIC_LOCK_HEADER]: firstBody?.state.updatedAt ?? '' },
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'review-steps' },
    })
    expect(second.status()).toBe(200)
    const secondBody = await readJsonSafe<{ state: TourState }>(second)
    expect(secondBody?.state.stepKey).toBe('review-steps')

    const listed = (await listTours(request, user.token)).items.find((item) => item.id === TOUR_ID)
    expect(listed?.state).toMatchObject({ status: 'in_progress', stepKey: 'review-steps' })
  })

  test('a stale optimistic lock header yields 409 optimistic_lock_conflict', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const user = await createUser(request, 'stale', { roles: ['admin'] })
    const created = await apiRequest(request, 'PUT', STATE_PATH, {
      token: user.token,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
    })
    expect(created.status()).toBe(200)
    const stale = await apiRequest(request, 'PUT', STATE_PATH, {
      token: user.token,
      headers: { [OPTIMISTIC_LOCK_HEADER]: STALE_UPDATED_AT },
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'review-steps' },
    })
    expect(stale.status()).toBe(409)
    const body = await readJsonSafe<{ code?: string }>(stale)
    expect(body?.code).toBe('optimistic_lock_conflict')
  })

  test('unknown tour, unknown version and unknown step are rejected with 422', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const unknownTour = await apiRequest(request, 'PUT', '/api/guided_tours/states/not.a-real-tour', {
      token: adminToken,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'pick-definition' },
    })
    expect(unknownTour.status()).toBe(422)
    const unknownVersion = await apiRequest(request, 'PUT', STATE_PATH, {
      token: adminToken,
      data: { tourVersion: 999, status: 'in_progress', stepKey: 'pick-definition' },
    })
    expect(unknownVersion.status()).toBe(422)
    const unknownStep = await apiRequest(request, 'PUT', STATE_PATH, {
      token: adminToken,
      data: { tourVersion: 1, status: 'in_progress', stepKey: 'no-such-step' },
    })
    expect(unknownStep.status()).toBe(422)
  })

  test('state is per user: a second user sees no state for the same tour', async ({ request }) => {
    expect(await toggle?.set(true)).toBe(true)
    const owner = await createUser(request, 'owner', { roles: ['admin'] })
    const other = await createUser(request, 'other', { roles: ['admin'] })
    const saved = await apiRequest(request, 'PUT', STATE_PATH, {
      token: owner.token,
      data: { tourVersion: 1, status: 'completed' },
    })
    expect(saved.status()).toBe(200)
    const ownerTour = (await listTours(request, owner.token)).items.find((item) => item.id === TOUR_ID)
    expect(ownerTour?.state?.status).toBe('completed')
    const otherTour = (await listTours(request, other.token)).items.find((item) => item.id === TOUR_ID)
    expect(otherTour).toBeDefined()
    expect(otherTour?.state).toBeNull()
  })
})
