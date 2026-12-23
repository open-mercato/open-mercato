const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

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

const loadAllWidgetsMock = jest.fn()
const resolveAllowedWidgetIdsMock = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async () => null),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/widgets', () => ({
  loadAllWidgets: (...args: unknown[]) => loadAllWidgetsMock(...args),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/access', () => ({
  resolveAllowedWidgetIds: (...args: unknown[]) => resolveAllowedWidgetIdsMock(...args),
}))

jest.mock('@open-mercato/core/modules/dashboards/lib/layoutScope', () => ({
  resolveDashboardOrganization: jest.fn(),
}))

import { resolveDashboardOrganization } from '@open-mercato/core/modules/dashboards/lib/layoutScope'
import { registerAnalyticsModuleConfigs } from '@open-mercato/shared/modules/analytics'
import { analyticsConfig as customersAnalyticsConfig } from '@open-mercato/core/modules/customers/analytics'
import { PATCH } from '../[itemId]/route'
import { GET, PUT } from '../route'

registerAnalyticsModuleConfigs([customersAnalyticsConfig])

const widget = (id: string, extra: Record<string, unknown> = {}) => ({ key: `core:${id}`, moduleId: 'dashboards', metadata: { id, title: id, ...extra } })

const registry = [
  widget('dashboards.analytics.customMetric'),
  widget('dashboards.analytics.newCustomersKpi', { defaultSize: 'sm' }),
  widget('dashboards.analytics.pipelineSummary'),
  widget('customers.dashboard.nextInteractions', { defaultEnabled: true }),
  widget('customers.dashboard.todos', { defaultEnabled: true }),
  widget('customers.dashboard.newDeals', { defaultEnabled: true, defaultSize: 'sm' }),
  widget('dashboards.attention', { defaultEnabled: true, defaultSize: 'full' }),
  widget('sales.dashboard.newOrders', { defaultEnabled: true }),
]
const allWidgetIds = registry.map((entry) => entry.metadata.id)
const crmFeatures = ['dashboards.view', 'dashboards.configure', 'analytics.view', 'customers.deals.view']

const placed = (widgetId: string, index: number, size = 'md') => ({ id: `44444444-4444-4444-8444-00000000000${index}`, widgetId, order: index, priority: index, size })
const automaticItems = [
  placed('customers.dashboard.nextInteractions', 0),
  placed('customers.dashboard.todos', 1),
  placed('customers.dashboard.newDeals', 2, 'sm'),
  placed('dashboards.attention', 3, 'full'),
  placed('sales.dashboard.newOrders', 4),
]

type StoredState = {
  items: Array<{ widgetId: string }>
  presets?: Array<{ id: string; name: string; items: Array<{ widgetId: string }> }>
  activePresetId?: string
  homeDefault?: string
  starterViews?: string[]
}

function buildRequest(): Request {
  return new Request('http://localhost/api/dashboards/layout', { method: 'GET' })
}

describe('dashboards layout GET: the CRM view as the starting view', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.fork.mockReturnValue(em)
    em.transactional.mockImplementation(async (work: (tem: unknown) => unknown) => work(em))
    em.flush.mockResolvedValue(undefined)
    em.find.mockResolvedValue([])
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({ id: 'rec', ...payload }))
    rbac.getEffectiveFeatures.mockResolvedValue(crmFeatures)
    rbac.userHasAllFeatures.mockResolvedValue(true)
    jest.mocked(resolveDashboardOrganization).mockResolvedValue(organizationId)
    loadAllWidgetsMock.mockResolvedValue(registry)
    resolveAllowedWidgetIdsMock.mockResolvedValue(allWidgetIds)
  })

  it('starts a new layout with the CRM view alone and opens it first', async () => {
    em.findOne.mockResolvedValue(null)

    const response = await GET(buildRequest())
    const body = await response.json()

    const created = em.create.mock.calls[0][1]
    expect(created.updatedAt).toBeInstanceOf(Date)
    expect(body.updatedAt).toBe(created.updatedAt.toISOString())
    const stored = created.layoutJson as StoredState
    expect(stored.presets).toHaveLength(1)
    expect(stored.presets?.[0].name).toBe('CRM')
    expect(stored.presets?.[0].items).toHaveLength(10)
    expect(stored.homeDefault).toBe(stored.presets?.[0].id)
    expect(stored.activePresetId).toBe(stored.presets?.[0].id)
    expect(stored.starterViews).toEqual(['crm'])
    expect(body.layout.homeDefault).toBe(stored.homeDefault)
    expect(body.layout.presets).toHaveLength(1)
    expect(body.layout.items).toHaveLength(10)
    expect(body.layout.starterViews).toBeUndefined()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('keeps the default widget list for a caller who cannot see deals', async () => {
    em.findOne.mockResolvedValue(null)
    rbac.getEffectiveFeatures.mockResolvedValue(['dashboards.view'])
    resolveAllowedWidgetIdsMock.mockResolvedValue(['dashboards.attention', 'sales.dashboard.newOrders'])

    const response = await GET(buildRequest())
    const body = await response.json()

    const stored = em.create.mock.calls[0][1].layoutJson
    expect(Array.isArray(stored)).toBe(true)
    expect(body.layout.items.map((item: { widgetId: string }) => item.widgetId)).toEqual(['dashboards.attention', 'sales.dashboard.newOrders'])
    expect(body.layout.presets).toBeUndefined()
    expect(body.layout.homeDefault).toBeUndefined()
  })

  it('puts the CRM view in front of a layout the user never changed and keeps its widgets as the next view', async () => {
    const storedLayout: { id: string; layoutJson: unknown } = { id: 'layout-1', layoutJson: [...automaticItems] }
    em.findOne.mockResolvedValue(storedLayout)

    const response = await GET(buildRequest())
    const body = await response.json()

    const stored = storedLayout.layoutJson as StoredState
    expect(stored.presets?.map((preset) => preset.name)).toEqual(['CRM', 'My dashboard'])
    expect(stored.presets?.[1].items.map((item) => item.widgetId)).toEqual(automaticItems.map((item) => item.widgetId))
    expect(stored.homeDefault).toBe(stored.presets?.[0].id)
    expect(stored.starterViews).toEqual(['crm'])
    expect(body.layout.presets.map((preset: { name: string }) => preset.name)).toEqual(['CRM', 'My dashboard'])
    expect(body.layout.activePresetId).toBe(stored.presets?.[0].id)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('only marks a layout the user arranged themselves', async () => {
    const ownView = { id: 'own', name: 'Pipeline review', items: [placed('dashboards.analytics.pipelineSummary', 0)] }
    const storedLayout: { id: string; layoutJson: unknown } = {
      id: 'layout-1',
      layoutJson: { items: ownView.items, presets: [ownView], activePresetId: 'own' },
    }
    em.findOne.mockResolvedValue(storedLayout)

    const response = await GET(buildRequest())
    const body = await response.json()

    const stored = storedLayout.layoutJson as StoredState
    expect(stored.presets?.map((preset) => preset.name)).toEqual(['Pipeline review'])
    expect(stored.homeDefault).toBeUndefined()
    expect(stored.starterViews).toEqual(['crm'])
    expect(body.layout.presets).toHaveLength(1)
    expect(body.layout.homeDefault).toBeUndefined()
  })

  it('does not offer the view a second time, also after the user deleted it', async () => {
    const storedLayout = {
      id: 'layout-1',
      layoutJson: { items: [...automaticItems], starterViews: ['crm'] },
      createdAt: new Date('2026-11-27T10:00:00.000Z'),
      updatedAt: null,
    }
    em.findOne.mockResolvedValue(storedLayout)

    const response = await GET(buildRequest())
    const body = await response.json()

    expect((storedLayout.layoutJson as StoredState).presets).toBeUndefined()
    expect(body.layout.presets).toBeUndefined()
    expect(body.updatedAt).toBe(storedLayout.createdAt.toISOString())
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each(['GET', 'PUT', 'PATCH'])('stops %s before accessing a rejected organization', async (method) => {
    const denied = new Response(null, { status: 422 })
    jest.mocked(resolveDashboardOrganization).mockResolvedValueOnce(denied)
    const item = automaticItems[0]
    const request = new Request('http://localhost/api/dashboards/layout', {
      method,
      body: method === 'GET' ? undefined : JSON.stringify(method === 'PUT' ? { items: [item] } : { size: 'lg' }),
    })
    const result = method === 'GET' ? await GET(request)
      : method === 'PUT' ? await PUT(request)
        : await PATCH(request, { params: { itemId: item.id } })

    expect(result).toBe(denied)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('keeps the selected organization and home view across a full save and a legacy item edit', async () => {
    const selected = '55555555-5555-4555-8555-555555555555'
    jest.mocked(resolveDashboardOrganization).mockResolvedValue(selected)
    const item = automaticItems[0]
    const preset = { id: 'my-view', name: 'My view', items: [item] }
    const storedLayout = { layoutJson: { items: [], starterViews: ['crm'] } }
    em.findOne.mockResolvedValue(storedLayout)

    const saved = await PUT(new Request('http://localhost/api/dashboards/layout', {
      method: 'PUT',
      body: JSON.stringify({ items: [item], presets: [preset], activePresetId: preset.id, homeDefault: preset.id }),
    }))
    expect(saved.status).toBe(200)
    const patched = await PATCH(new Request(`http://localhost/api/dashboards/layout/${item.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ size: 'lg' }),
    }), { params: { itemId: item.id } })
    expect(patched.status).toBe(200)
    const body = await (await GET(buildRequest())).json()

    expect(body.context.organizationId).toBe(selected)
    expect(body.layout.homeDefault).toBe(preset.id)
    expect(body.layout.activePresetId).toBe(preset.id)
    expect(body.layout.items[0].size).toBe('lg')
    expect(body.layout.presets[0].items[0].size).toBe(item.size)
    expect(storedLayout.layoutJson.starterViews).toEqual(['crm'])
    expect(em.findOne.mock.calls.map(([, where]) => where.organizationId)).toEqual([selected, selected, selected])
    expect(em.flush).toHaveBeenCalledTimes(2)
  })

  it('carries the marker through a save that does not send it', async () => {
    const storedLayout: { id: string; layoutJson: unknown; updatedAt: Date } = {
      id: 'layout-1',
      layoutJson: { items: [...automaticItems], starterViews: ['crm'] },
      updatedAt: new Date('2026-11-27T10:00:00.000Z'),
    }
    em.findOne.mockResolvedValue(storedLayout)

    const response = await PUT(new Request('http://localhost/api/dashboards/layout', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: [automaticItems[0]], presets: [] }),
    }))

    expect(response.status).toBe(200)
    const stored = storedLayout.layoutJson as StoredState
    expect(stored.items).toHaveLength(1)
    expect(stored.starterViews).toEqual(['crm'])
  })
})
