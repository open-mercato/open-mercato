import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildOptimisticLockConflictBody } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resetGuidedTourConfigForTests } from '../lib/config'

const getAuthFromRequest = jest.fn()
const findOneWithDecryption = jest.fn()
const loadGuidedTourRegistries = jest.fn()
const runRouteMutationGuards = jest.fn()
const execute = jest.fn()
const runAfterSuccess = jest.fn(async () => undefined)
const userHasAllFeatures = jest.fn()
const resolveAuthorizedOrganizationIdForRequest = jest.fn()
let toggleOn = true

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequest(...args),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdForRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/guided-tours/registry-loader', () => ({
  loadGuidedTourRegistries: () => loadGuidedTourRegistries(),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => runRouteMutationGuards(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'featureTogglesService') return { getBoolConfig: async () => ({ ok: true, value: toggleOn }) }
      if (name === 'commandBus') return { execute: (...args: unknown[]) => execute(...args) }
      if (name === 'em') return {}
      if (name === 'rbacService') return { userHasAllFeatures: (...args: unknown[]) => userHasAllFeatures(...args) }
      throw new Error(`unexpected ${name}`)
    },
  }),
}))

import { PUT, metadata, openApi } from '../api/states/[tourId]/route'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const USER = '33333333-3333-4333-8333-333333333333'
const TOUR_ID = 'workflows.first-run'

const savedState = {
  tourId: TOUR_ID,
  tourVersion: 1,
  status: 'in_progress',
  stepKey: 'two',
  startedAt: '2026-12-10T00:00:00.000Z',
  completedAt: null,
  dismissedAt: null,
  updatedAt: '2026-12-10T00:00:00.000Z',
}

function put(body: unknown, tourId = TOUR_ID) {
  const req = new Request(`http://localhost/api/guided_tours/states/${tourId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return PUT(req, { params: Promise.resolve({ tourId }) })
}

describe('PUT /api/guided_tours/states/:tourId', () => {
  beforeEach(() => {
    process.env.GUIDED_TOUR_ENABLED = 'true'
    resetGuidedTourConfigForTests()
    toggleOn = true
    getAuthFromRequest.mockResolvedValue({ sub: USER, tenantId: TENANT, orgId: ORG })
    resolveAuthorizedOrganizationIdForRequest.mockResolvedValue(ORG)
    findOneWithDecryption.mockResolvedValue(null)
    loadGuidedTourRegistries.mockResolvedValue({
      tourAnchorEntries: [],
      guidedTourEntries: [
        {
          moduleId: 'workflows',
          tours: [
            {
              id: TOUR_ID,
              version: 1,
              titleKey: 'title',
              requiredFeatures: [],
              autoStart: false,
              steps: [
                { key: 'one', anchor: 'workflows.nav.instances', titleKey: 'a', advanceOn: { type: 'next' } },
                { key: 'two', anchor: 'workflows.nav.instances', titleKey: 'b', advanceOn: { type: 'next' } },
              ],
            },
          ],
        },
      ],
    })
    runRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess })
    userHasAllFeatures.mockResolvedValue(true)
    execute.mockResolvedValue({ result: { stateId: 'state-1', state: savedState }, logEntry: null })
  })
  afterEach(() => {
    delete process.env.GUIDED_TOUR_ENABLED
    resetGuidedTourConfigForTests()
    jest.clearAllMocks()
  })

  it('requires the view feature and documents the route', () => {
    expect(metadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['guided_tours.view'] })
    expect(openApi.methods.PUT).toBeDefined()
  })

  it('returns 404 when the standalone toggle is off', async () => {
    toggleOn = false
    expect((await put({ tourVersion: 1, status: 'in_progress' })).status).toBe(404)
    expect(execute).not.toHaveBeenCalled()
  })

  it('saves the state for the authenticated user only', async () => {
    const res = await put({ tourVersion: 1, status: 'in_progress', stepKey: 'two', userId: 'someone-else' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ state: savedState })
    const [commandId, options] = execute.mock.calls[0]
    expect(commandId).toBe('guided_tours.tour_state.save')
    expect(options.input).toEqual({ tourVersion: 1, status: 'in_progress', stepKey: 'two', tourId: TOUR_ID })
    expect(options.ctx.auth.sub).toBe(USER)
    expect(options.ctx.selectedOrganizationId).toBe(ORG)
    expect(runRouteMutationGuards.mock.calls[0][0]).toMatchObject({
      auth: { userId: USER, tenantId: TENANT, organizationId: ORG },
      input: { resourceKind: 'guided_tours.tour_state', resourceId: null, operation: 'create' },
    })
    expect(runAfterSuccess).toHaveBeenCalledWith('state-1')
  })

  it('passes the existing state id to the guards on update', async () => {
    findOneWithDecryption.mockResolvedValue({ id: 'state-1' })
    await put({ tourVersion: 1, status: 'completed' })
    expect(runRouteMutationGuards.mock.calls[0][0].input).toMatchObject({ resourceId: 'state-1', operation: 'update' })
  })

  it('returns 422 for an unknown tour', async () => {
    const res = await put({ tourVersion: 1, status: 'in_progress' }, 'workflows.missing')
    expect(res.status).toBe(422)
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns 422 for a step outside the tour version', async () => {
    expect((await put({ tourVersion: 1, status: 'in_progress', stepKey: 'nope' })).status).toBe(422)
    expect((await put({ tourVersion: 2, status: 'in_progress', stepKey: 'one' })).status).toBe(422)
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns 422 for an invalid body', async () => {
    expect((await put({ tourVersion: 1, status: 'paused' })).status).toBe(422)
  })

  it('returns the guard rejection without executing the command', async () => {
    runRouteMutationGuards.mockResolvedValue({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'Locked' },
      response: Response.json({ error: 'Locked' }, { status: 423 }),
    })
    const res = await put({ tourVersion: 1, status: 'completed' })
    expect(res.status).toBe(423)
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns 409 when the optimistic lock is stale', async () => {
    findOneWithDecryption.mockResolvedValue({ id: 'state-1' })
    execute.mockRejectedValue(
      new CrudHttpError(409, buildOptimisticLockConflictBody('2026-12-10T00:00:00.000Z', '2026-12-01T00:00:00.000Z')),
    )
    const res = await put({ tourVersion: 1, status: 'completed' })
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({ code: 'optimistic_lock_conflict' })
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('returns the interceptor refusal with its status and body', async () => {
    const body = { error: 'Action refused', code: 'example_policy' }
    execute.mockRejectedValue(new CommandInterceptorError('Action refused', { status: 422, body }))
    const res = await put({ tourVersion: 1, status: 'completed' })
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual(body)
    expect(res.headers.get('cache-control')).toContain('no-store')
    expect(runAfterSuccess).not.toHaveBeenCalled()
  })

  it('keeps the 500 fallback for an interceptor rejection without a status', async () => {
    execute.mockRejectedValue(new CommandInterceptorError('Action refused'))
    const res = await put({ tourVersion: 1, status: 'completed' })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'Internal server error' })
  })

  it('returns 422 for a malformed tour id', async () => {
    const res = await put({ tourVersion: 1, status: 'in_progress' }, '%E0%A4%A')
    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'Invalid tour id' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('returns 403 when the user lacks the tour required features', async () => {
    const registries = await loadGuidedTourRegistries()
    registries.guidedTourEntries[0].tours[0].requiredFeatures = ['workflows.instances.view']
    loadGuidedTourRegistries.mockResolvedValue(registries)
    userHasAllFeatures.mockResolvedValue(false)
    const res = await put({ tourVersion: 1, status: 'in_progress' })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'Forbidden' })
    expect(userHasAllFeatures).toHaveBeenCalledWith(USER, ['workflows.instances.view'], { tenantId: TENANT, organizationId: ORG })
    expect(runRouteMutationGuards).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('saves when the user has the tour required features', async () => {
    const registries = await loadGuidedTourRegistries()
    registries.guidedTourEntries[0].tours[0].requiredFeatures = ['workflows.instances.view']
    loadGuidedTourRegistries.mockResolvedValue(registries)
    expect((await put({ tourVersion: 1, status: 'in_progress' })).status).toBe(200)
    expect(execute).toHaveBeenCalled()
  })
})
