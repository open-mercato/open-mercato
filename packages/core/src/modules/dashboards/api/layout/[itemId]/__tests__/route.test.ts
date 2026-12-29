import { LockMode } from '@mikro-orm/postgresql'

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
  loadAcl: jest.fn(),
  userHasAllFeatures: jest.fn(),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'em') return em
    if (name === 'rbacService') return rbac
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/layoutScope', () => ({
  resolveDashboardOrganization: async () => organizationId,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

import { PATCH } from '../route'

function buildRequest(): Request {
  return new Request(`http://localhost/api/dashboards/layout/${layoutItemId}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ size: 'lg' }),
  })
}

describe('dashboards layout item route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.transactional.mockImplementation(async (work: (tem: unknown) => unknown) => work(em))
    em.flush.mockResolvedValue(undefined)
    rbac.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: [] })
    rbac.userHasAllFeatures.mockResolvedValue(true)
    em.findOne.mockResolvedValue({ layoutJson: [{ id: layoutItemId, widgetId: 'sales-summary', size: 'md' }] })
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
  })

  it('short-circuits the write when the mutation guard blocks the request', async () => {
    mutationGuard.validateMutation.mockResolvedValue({ ok: false, status: 409, body: { error: 'conflict' } })

    const response = await PATCH(buildRequest(), { params: { itemId: layoutItemId } })

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'conflict' })
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'dashboards.layout', resourceId: layoutItemId, operation: 'update' }),
    )
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('rejects a stale legacy write under the layout lock without changing the saved item', async () => {
    const layout = { layoutJson: [{ id: layoutItemId, widgetId: 'sales-summary', size: 'md' }], updatedAt: new Date('2026-07-07T01:00:00Z') }
    em.findOne.mockResolvedValue(layout)
    const request = buildRequest()
    request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', '2026-07-06T01:00:00.000Z')
    const response = await PATCH(request, { params: { itemId: layoutItemId } })
    expect(response.status).toBe(409)
    expect(layout.layoutJson[0].size).toBe('md')
    expect(em.flush).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('runs the after-success hook after a successful write', async () => {
    const response = await PATCH(buildRequest(), { params: { itemId: layoutItemId } })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ ok: true, updatedAt: expect.any(String) })
    expect(em.flush).toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'dashboards.layout', resourceId: layoutItemId, operation: 'update' }),
    )
  })

  it('updates object-shaped layouts without losing preferences', async () => {
    const layout = {
      layoutJson: {
        items: [{ id: layoutItemId, widgetId: 'sales-summary', order: 0, size: 'md' }],
        preferences: {
          dateRange: {
            preset: 'custom',
            from: '2024-01-01',
            to: '2024-01-31',
            compare: 'previous_year',
          },
        },
      },
    }
    em.findOne.mockResolvedValue(layout)

    const response = await PATCH(buildRequest(), { params: { itemId: layoutItemId } })

    expect(response.status).toBe(200)
    expect(layout.layoutJson).toEqual({
      items: [{ id: layoutItemId, widgetId: 'sales-summary', order: 0, priority: 0, size: 'lg', settings: undefined }],
      preferences: {
        dateRange: {
          preset: 'custom',
          from: '2024-01-01',
          to: '2024-01-31',
          compare: 'previous_year',
        },
      },
    })
  })

  it('locks the layout and preserves the saved views, home default and starter markers', async () => {
    const presetId = '77777777-7777-4777-8777-777777777777'
    const layout = {
      layoutJson: {
        items: [{ id: layoutItemId, widgetId: 'sales-summary', order: 0, size: 'md' }],
        presets: [
          {
            id: presetId,
            name: 'Executive view',
            items: [{ id: layoutItemId, widgetId: 'sales-summary', order: 0, size: 'md' }],
          },
        ],
        activePresetId: presetId,
        homeDefault: presetId,
        starterViews: ['crm'],
      },
    }
    em.findOne.mockResolvedValue(layout)

    const response = await PATCH(buildRequest(), { params: { itemId: layoutItemId } })

    expect(response.status).toBe(200)
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      { userId, tenantId, organizationId, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    expect(layout.layoutJson).toEqual({
      items: [{ id: layoutItemId, widgetId: 'sales-summary', order: 0, priority: 0, size: 'lg', settings: undefined }],
      presets: [
        {
          id: presetId,
          name: 'Executive view',
          items: [{ id: layoutItemId, widgetId: 'sales-summary', order: 0, priority: 0, size: 'md', settings: undefined }],
        },
      ],
      activePresetId: presetId,
      homeDefault: presetId,
      starterViews: ['crm'],
    })
  })
})
