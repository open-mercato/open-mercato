/**
 * Saved views live inside the layout row, and the layout PUT replaces that row. Two things must hold:
 * a client that knows nothing about views (it sends no `presets` key) must not erase them, and a view
 * that is deleted takes its shares and hide markers with it.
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
  remove: jest.fn(),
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
  loadAllWidgets: jest.fn(async () => [{ metadata: { id: 'sales-summary' } }]),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/access', () => ({
  resolveAllowedWidgetIds: jest.fn(async () => ['sales-summary']),
}))

import { PUT } from '../route'
import { DashboardViewShare } from '../../../data/entities'

type StoredLayout = { items: unknown[]; preferences?: Record<string, unknown>; presets?: Array<{ id: string; name: string; items: unknown[]; preferences?: Record<string, unknown> }>; activePresetId?: string; homeDefault?: string }

function buildRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/dashboards/layout', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

const items = [{ id: layoutItemId, widgetId: 'sales-summary', order: 0 }]

describe('dashboards layout PUT and saved views', () => {
  let stored: { layoutJson: StoredLayout; updatedAt: Date | null }

  beforeEach(() => {
    jest.clearAllMocks()
    stored = {
      layoutJson: {
        items: [],
        presets: [{ id: 'view-a', name: 'Sales', items: [] }, { id: 'view-b', name: 'Ops', items: [] }],
        activePresetId: 'view-a',
        homeDefault: 'view-b',
      },
      updatedAt: new Date('2026-11-10T09:00:00.000Z'),
    }
    em.fork.mockReturnValue(em)
    em.transactional.mockImplementation(async (work: (tem: unknown) => unknown) => work(em))
    em.flush.mockResolvedValue(undefined)
    em.find.mockResolvedValue([])
    em.findOne.mockImplementation(async () => stored)
    rbac.userHasAllFeatures.mockResolvedValue(true)
    rbac.getEffectiveFeatures.mockResolvedValue(['dashboards.view', 'dashboards.configure'])
  })

  it('keeps the stored views when the client sends no views at all', async () => {
    const response = await PUT(buildRequest({ items }))

    expect(response.status).toBe(200)
    expect(stored.layoutJson.presets?.map((preset) => preset.id)).toEqual(['view-a', 'view-b'])
    expect(stored.layoutJson.activePresetId).toBe('view-a')
    expect(stored.layoutJson.homeDefault).toBe('view-b')
    expect(stored.layoutJson.items).toHaveLength(1)
    expect(em.find).not.toHaveBeenCalled()
  })

  it('removes every view when the client sends an empty list', async () => {
    const response = await PUT(buildRequest({ items, presets: [] }))

    expect(response.status).toBe(200)
    expect(stored.layoutJson.presets).toBeUndefined()
    expect(stored.layoutJson.activePresetId).toBeUndefined()
  })

  it('deletes the shares and hide markers of a view that is no longer in the list', async () => {
    const shareOfDeletedView = { id: 'share-1', presetId: 'view-b' }
    em.find.mockResolvedValue([shareOfDeletedView])

    const response = await PUT(buildRequest({ items, presets: [{ id: 'view-a', name: 'Sales', items: [] }], activePresetId: 'view-a' }))

    expect(response.status).toBe(200)
    expect(em.find).toHaveBeenCalledWith(DashboardViewShare, {
      ownerUserId: userId,
      presetId: { $in: ['view-b'] },
      tenantId,
      organizationId,
    }, undefined)
    expect(em.remove).toHaveBeenCalledWith(shareOfDeletedView)
    expect(stored.layoutJson.presets?.map((preset) => preset.id)).toEqual(['view-a'])
    const findOrder = em.find.mock.invocationCallOrder[0]
    const flushOrder = em.flush.mock.invocationCallOrder[0]
    expect(findOrder).toBeLessThan(flushOrder)
  })

  it('does not look for shares when no view was removed', async () => {
    const response = await PUT(buildRequest({ items, presets: stored.layoutJson.presets, activePresetId: 'view-a' }))

    expect(response.status).toBe(200)
    expect(em.find).not.toHaveBeenCalled()
    expect(em.remove).not.toHaveBeenCalled()
  })

  describe('view filters', () => {
    const personal = { 'owner-1:view-9': [{ dimension: 'owner', operator: 'in', values: ['user-1'] }] }
    const dateRange = { preset: 'last_30_days', compare: 'previous_period' }

    beforeEach(() => {
      stored.layoutJson.preferences = { dateRange, viewFilters: personal }
    })

    it('keeps the personal filter sets when the client sends preferences without them', async () => {
      const response = await PUT(buildRequest({ items, preferences: { dateRange } }))

      expect(response.status).toBe(200)
      expect(stored.layoutJson.preferences).toEqual({ dateRange, viewFilters: personal })
    })

    it('keeps the personal filter sets when the client sends no preferences', async () => {
      const response = await PUT(buildRequest({ items }))

      expect(response.status).toBe(200)
      expect(stored.layoutJson.preferences).toEqual({ dateRange, viewFilters: personal })
    })

    it('replaces the personal filter sets with the ones sent, also with an empty map', async () => {
      const next = { 'owner-2:view-3': [] }
      await PUT(buildRequest({ items, preferences: { dateRange, viewFilters: next } }))
      expect(stored.layoutJson.preferences?.viewFilters).toEqual(next)

      await PUT(buildRequest({ items, preferences: { dateRange, viewFilters: {} } }))
      expect(stored.layoutJson.preferences?.viewFilters).toEqual({})
    })

    it('stores the filters of a saved view with its preferences', async () => {
      const filters = [{ dimension: 'salesChannel', operator: 'in', values: ['channel-1'] }]
      const response = await PUT(buildRequest({
        items,
        preferences: { dateRange, filters },
        presets: [{ id: 'view-a', name: 'Sales', items: [], preferences: { dateRange, filters } }],
        activePresetId: 'view-a',
      }))

      expect(response.status).toBe(200)
      expect(stored.layoutJson.presets?.[0].preferences).toEqual({ dateRange, filters })
      expect(stored.layoutJson.preferences).toMatchObject({ filters, viewFilters: personal })
    })

    it('refuses a view filter with an unknown operator', async () => {
      const response = await PUT(buildRequest({
        items,
        preferences: { dateRange, filters: [{ dimension: 'owner', operator: 'like', values: ['x'] }] },
      }))

      expect(response.status).toBe(400)
    })
  })
})
