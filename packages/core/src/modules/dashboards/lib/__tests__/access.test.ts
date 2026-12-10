/**
 * @jest-environment node
 */
import type { EntityManager } from '@mikro-orm/postgresql'

const mockFindWithDecryption = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))

import { resolveAllowedWidgetIds } from '../access'
import customerGrowth from '../../../customers/widgets/dashboard/new-customers-kpi/widget'

type WidgetInput = { metadata: { id: string; features?: string[] } }

function widget(id: string, features?: string[]): WidgetInput {
  return { metadata: { id, ...(features ? { features } : {}) } }
}

const baseCtx = {
  userId: 'user-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  features: [] as string[],
  isSuperAdmin: false,
}

type EmStub = {
  findOne: jest.Mock
  find: jest.Mock
}

function makeEm(options: { userRecord?: unknown; roleRecords?: unknown[] }): EmStub {
  return {
    findOne: jest.fn(async () => options.userRecord ?? null),
    find: jest.fn(async () => options.roleRecords ?? []),
  }
}

beforeEach(() => {
  mockFindWithDecryption.mockReset()
  mockFindWithDecryption.mockResolvedValue([])
})

describe('resolveAllowedWidgetIds', () => {
  test('non-empty user override wins and skips role-level lookups', async () => {
    const em = makeEm({ userRecord: { mode: 'override', widgetIdsJson: ['a', 'b'] } })
    const widgets = [widget('a'), widget('b'), widget('c')]

    const result = await resolveAllowedWidgetIds(em as unknown as EntityManager, baseCtx, widgets)

    expect(result).toEqual(['a', 'b'])
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
  })

  test('empty user override returns no widgets without role lookups', async () => {
    const em = makeEm({ userRecord: { mode: 'override', widgetIdsJson: [] } })
    const widgets = [widget('a'), widget('b')]

    const result = await resolveAllowedWidgetIds(em as unknown as EntityManager, baseCtx, widgets)

    expect(result).toEqual([])
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
  })

  test('feature gating still applies to a user override selection', async () => {
    const em = makeEm({ userRecord: { mode: 'override', widgetIdsJson: ['a', 'b'] } })
    const widgets = [widget('a'), widget('b', ['dashboards.secret'])]

    const result = await resolveAllowedWidgetIds(em as unknown as EntityManager, baseCtx, widgets)

    expect(result).toEqual(['a'])
    expect(em.find).not.toHaveBeenCalled()
  })

  test.each([
    { features: ['analytics.view', 'customers.people.view', 'customers.companies.view'], visible: true },
    { features: ['analytics.view', 'customers.people.view', 'customers.view'], visible: true },
    { features: ['analytics.view', 'customers.view'], visible: false },
    { features: ['analytics.view', 'customers.people.view'], visible: false },
    { features: ['customers.people.view', 'customers.view'], visible: false },
  ])('Customer Growth visibility is $visible with $features', async ({ features, visible }) => {
    const widgetId = customerGrowth.metadata.id
    const em = makeEm({ userRecord: { mode: 'override', widgetIdsJson: [widgetId] } })
    const result = await resolveAllowedWidgetIds(
      em as unknown as EntityManager,
      { ...baseCtx, features },
      [customerGrowth],
    )
    expect(result).toEqual(visible ? [widgetId] : [])
  })

  test('inherited mode aggregates role widgets', async () => {
    mockFindWithDecryption.mockResolvedValue([{ role: { id: 'role-1' } }])
    const em = makeEm({
      userRecord: { mode: 'inherit', widgetIdsJson: ['a'] },
      roleRecords: [{ roleId: 'role-1', tenantId: null, organizationId: null, widgetIdsJson: ['b'] }],
    })
    const widgets = [widget('a'), widget('b'), widget('c')]

    const result = await resolveAllowedWidgetIds(em as unknown as EntityManager, baseCtx, widgets)

    expect(result).toEqual(['b'])
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
    expect(em.find).toHaveBeenCalledTimes(1)
  })

  test('matches a wildcard covering an undeclared grant only for the bridged widget', async () => {
    const widgetId = customerGrowth.metadata.id
    const em = makeEm({ userRecord: { mode: 'override', widgetIdsJson: [widgetId, 'unrelated'] } })
    const features = ['analytics.view', 'customers.people.view']
    const loadLegacyGrants = jest.fn(async () => [...features, 'customers.view.*'])
    const result = await resolveAllowedWidgetIds(
      em as unknown as EntityManager,
      { ...baseCtx, features, loadLegacyGrants },
      [customerGrowth, widget('unrelated', ['customers.view'])],
    )
    expect(result).toEqual([widgetId])
    expect(loadLegacyGrants).toHaveBeenCalledTimes(1)
  })

  test('falls back to all widgets when there is no override and no role records', async () => {
    mockFindWithDecryption.mockResolvedValue([])
    const em = makeEm({ userRecord: null, roleRecords: [] })
    const widgets = [widget('a'), widget('b')]

    const result = await resolveAllowedWidgetIds(em as unknown as EntityManager, baseCtx, widgets)

    expect(result).toEqual(['a', 'b'])
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
  })
})
