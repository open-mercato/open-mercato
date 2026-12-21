/**
 * The layout PUT replaces every saved view at once, so a tab holding an older copy used to
 * overwrite edits made elsewhere. Saves now carry the version the client loaded and a stale
 * version answers 409 without touching the stored row.
 */
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const layoutItemId = '66666666-6666-4666-8666-666666666666'

const em = {
  fork: jest.fn(),
  transactional: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(),
}

const rbac = {
  getEffectiveFeatures: jest.fn(),
  userHasAllFeatures: jest.fn(),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return null
    if (name === 'em') return em
    if (name === 'rbacService') return rbac
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/layoutScope', () => ({
  resolveDashboardOrganization: async () => organizationId,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard', () => ({
  validateCrudMutationGuard: jest.fn(async () => ({ ok: true, shouldRunAfterSuccess: false, metadata: null })),
  runCrudMutationGuardAfterSuccess: jest.fn(async () => undefined),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/widgets', () => ({
  loadAllWidgets: jest.fn(async () => [{ key: 'sales:summary', moduleId: 'sales', metadata: { id: 'sales-summary' } }]),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => null,
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/access', () => ({
  resolveAllowedWidgetIds: jest.fn(async () => ['sales-summary']),
}))

import { GET, PUT } from '../route'

const storedVersion = new Date('2026-11-10T09:00:00.000Z')

function buildRequest(expectedVersion?: string): Request {
  return new Request('http://localhost/api/dashboards/layout', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(expectedVersion ? { 'x-om-ext-optimistic-lock-expected-updated-at': expectedVersion } : {}),
    },
    body: JSON.stringify({ items: [{ id: layoutItemId, widgetId: 'sales-summary', order: 0 }] }),
  })
}

describe('dashboards layout PUT optimistic lock', () => {
  let stored: { layoutJson: unknown; updatedAt: Date | null; createdAt?: Date }

  beforeEach(() => {
    jest.clearAllMocks()
    stored = { layoutJson: { items: [], presets: [{ id: 'view-a', name: 'Sales', items: [] }] }, updatedAt: storedVersion }
    em.fork.mockReturnValue(em)
    em.transactional.mockImplementation(async (work: (tem: unknown) => unknown) => work(em))
    em.flush.mockResolvedValue(undefined)
    em.findOne.mockImplementation(async () => stored)
    rbac.userHasAllFeatures.mockResolvedValue(true)
    rbac.getEffectiveFeatures.mockResolvedValue(['dashboards.view', 'dashboards.configure'])
  })

  it('rejects a save made from an older copy and leaves the stored views untouched', async () => {
    const response = await PUT(buildRequest('2026-11-10T08:00:00.000Z'))

    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body.code).toBe('optimistic_lock_conflict')
    expect(body.currentUpdatedAt).toBe(storedVersion.toISOString())
    expect(em.flush).not.toHaveBeenCalled()
    expect(stored.layoutJson).toEqual({ items: [], presets: [{ id: 'view-a', name: 'Sales', items: [] }] })
  })

  it('checks the creation timestamp on older layouts that have never been updated', async () => {
    stored.updatedAt = null
    stored.createdAt = storedVersion

    const stale = await PUT(buildRequest('2026-11-10T08:00:00.000Z'))
    expect(stale.status).toBe(409)
    expect((await stale.json()).currentUpdatedAt).toBe(storedVersion.toISOString())
    expect(em.flush).not.toHaveBeenCalled()

    const matching = await PUT(buildRequest(storedVersion.toISOString()))
    expect(matching.status).toBe(200)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('saves when the version matches and returns the new version', async () => {
    const response = await PUT(buildRequest(storedVersion.toISOString()))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(typeof body.updatedAt).toBe('string')
    expect(body.updatedAt).not.toBe(storedVersion.toISOString())
  })

  it('keeps accepting clients that send no version', async () => {
    const response = await PUT(buildRequest())

    expect(response.status).toBe(200)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it.each(['first', 'existing'])('accepts just one overlapping save of the %s layout version', async (scenario) => {
    if (scenario === 'first') {
      em.findOne.mockResolvedValueOnce(null)
      em.create.mockImplementationOnce((_entity: unknown, data: typeof stored) => {
        stored = data
        return stored
      })
    }
    jest.useFakeTimers({ now: storedVersion })
    let version: string
    try {
      const loaded = await GET(new Request('http://localhost/api/dashboards/layout'))
      version = (await loaded.json()).updatedAt
      expect(version).toBe(storedVersion.toISOString())
    } finally {
      jest.useRealTimers()
    }
    em.flush.mockClear()
    let queue: Promise<unknown> = Promise.resolve()
    em.transactional.mockImplementation((work: (tem: unknown) => Promise<unknown>) => {
      const run = queue.then(() => work(em))
      queue = run.catch(() => undefined)
      return run
    })
    em.findOne.mockImplementation(async (_entity: unknown, _where: unknown, options?: { lockMode?: number }) => {
      if (options?.lockMode === undefined) throw new Error('the PUT must read the layout row with a lock')
      return stored
    })

    const [first, second] = await Promise.all([
      PUT(buildRequest(version)),
      PUT(buildRequest(version)),
    ])

    expect([first.status, second.status].sort()).toEqual([200, 409])
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('answers 409 when another save created the first layout row at the same moment', async () => {
    const winnerVersion = new Date('2026-11-10T10:00:00.000Z')
    let created = false
    em.findOne.mockImplementation(async () => (created ? { layoutJson: { items: [] }, updatedAt: winnerVersion } : null))
    em.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({ ...data }))
    em.flush.mockImplementation(async () => {
      created = true
      throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
    })

    const response = await PUT(buildRequest())

    expect(response.status).toBe(409)
    expect((await response.json()).currentUpdatedAt).toBe(winnerVersion.toISOString())
  })
})
