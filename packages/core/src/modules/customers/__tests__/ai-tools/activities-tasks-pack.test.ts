/**
 * Step 3.9 — `customers.list_activities` / `customers.list_tasks` unit tests.
 */
const findWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
  findOneWithDecryption: jest.fn(),
}))

jest.mock('../../lib/conversationShares', () => ({
  listGrantsForViewer: jest.fn(async () => []),
  listSharedChannelIds: jest.fn(async () => []),
}))

jest.mock('../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn(async () => ({ unified: false, legacyAdapters: true })),
}))

import './scope-fixture'
import activitiesTasksAiTools from '../../ai-tools/activities-tasks-pack'
import { listGrantsForViewer, listSharedChannelIds } from '../../lib/conversationShares'
import { knownFeatureIds, makeCtx } from './shared'

function findTool(name: string) {
  const tool = activitiesTasksAiTools.find((entry) => entry.name === name)
  if (!tool) throw new Error(`tool ${name} missing`)
  return tool
}

describe('customers.list_activities', () => {
  const tool = findTool('customers.list_activities')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares existing RBAC features', () => {
    expect(tool.requiredFeatures).toContain('customers.activities.view')
    for (const feature of tool.requiredFeatures!) expect(knownFeatureIds.has(feature)).toBe(true)
    expect(tool.isMutation).toBeFalsy()
  })

  it('rejects limit > 100', () => {
    expect(tool.inputSchema.safeParse({ limit: 150 }).success).toBe(false)
  })

  it('filters cross-tenant rows and scopes conversation visibility to the allowed organizations', async () => {
    findWithDecryptionMock.mockResolvedValueOnce([
      {
        id: 'a1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        interactionType: 'call',
        title: 'followup',
        createdAt: new Date('2024-01-01'),
      },
      {
        id: 'a2',
        tenantId: 'tenant-2',
        organizationId: 'org-1',
        interactionType: 'call',
        title: 'cross',
        createdAt: new Date('2024-01-02'),
      },
    ]).mockResolvedValueOnce([])
    const ctx = makeCtx({ organizationId: null, allowedOrganizationIds: ['org-1', 'org-2'] })
    Object.assign(ctx.em, {
      createQueryBuilder: jest.fn(() => ({ select: () => ({ where: () => ({}) }) })),
    })
    ctx.em.count.mockResolvedValue(2)
    const result = (await tool.handler({}, ctx as never)) as Record<string, unknown>
    const items = result.items as Array<Record<string, unknown>>
    expect(items.map((item) => item.id)).toEqual(['a1'])
    expect(findWithDecryptionMock.mock.calls[0][2].tenantId).toBe('tenant-1')
    const scope = expect.objectContaining({ tenantId: 'tenant-1', organizationIds: ['org-1', 'org-2'] })
    expect(listGrantsForViewer).toHaveBeenCalledWith(ctx.em, scope, ctx.userId)
    expect(listSharedChannelIds).toHaveBeenCalledWith(ctx.em, scope, ctx.userId)
  })
})

describe('customers.list_tasks', () => {
  const tool = findTool('customers.list_tasks')

  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it('declares existing RBAC features', () => {
    expect(tool.requiredFeatures).toContain('customers.interactions.view')
    for (const feature of tool.requiredFeatures!) expect(knownFeatureIds.has(feature)).toBe(true)
  })

  it('rejects limit > 100', () => {
    expect(tool.inputSchema.safeParse({ limit: 200 }).success).toBe(false)
  })

  it('merges interaction tasks and legacy links within the allowed organizations', async () => {
    findWithDecryptionMock
      .mockResolvedValueOnce([
        {
          id: 'i1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          interactionType: 'task',
          title: 'Call Alice',
          status: 'planned',
          createdAt: new Date('2024-01-01'),
        },
        {
          id: 'i2',
          tenantId: 'tenant-2',
          organizationId: 'org-1',
          interactionType: 'task',
          title: 'cross',
          status: 'planned',
          createdAt: new Date('2024-01-01'),
        },
      ])
      .mockResolvedValueOnce([
        {
          id: 'l1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          todoId: 't1',
          todoSource: 'customers:interaction',
          createdAt: new Date('2024-01-02'),
        },
        { id: 'l2', tenantId: 'tenant-1', organizationId: 'org-2', todoId: 't2' },
      ])
    const ctx = makeCtx({ organizationId: null, allowedOrganizationIds: ['org-1'] })
    const result = (await tool.handler({}, ctx as never)) as Record<string, unknown>
    const items = result.items as Array<Record<string, unknown>>
    expect(items.map((entry) => entry.id)).toEqual(['i1', 'l1'])
    expect(result.total).toBe(2)
    for (const [, , where] of findWithDecryptionMock.mock.calls) {
      expect(where).toMatchObject({ tenantId: 'tenant-1', organizationId: { $in: ['org-1'] } })
    }
  })
})

describe('customers comment listings', () => {
  beforeEach(() => {
    findWithDecryptionMock.mockReset()
  })

  it.each(['customers.list_deal_comments', 'customers.list_record_comments'])(
    'scopes %s rows and totals to the allowed organizations',
    async (name) => {
      const dealId = '0e4a4e66-2894-4f6c-96bb-fdfa32a9177b'
      const ctx = makeCtx({ organizationId: null, allowedOrganizationIds: ['org-1'] })
      findWithDecryptionMock.mockResolvedValue([
        { id: 'comment-1', tenantId: 'tenant-1', organizationId: 'org-1', deal: dealId },
        { id: 'comment-2', tenantId: 'tenant-1', organizationId: 'org-2', deal: dealId },
      ])
      ctx.em.count.mockResolvedValue(1)

      await expect(findTool(name).handler({ dealId }, ctx as never)).resolves.toMatchObject({
        items: [expect.objectContaining({ id: 'comment-1' })],
        total: 1,
      })
      expect(findWithDecryptionMock.mock.calls[0][2]).toMatchObject({
        tenantId: 'tenant-1',
        organizationId: { $in: ['org-1'] },
        deal: dealId,
      })
      expect(ctx.em.count.mock.calls[0][1]).toEqual(findWithDecryptionMock.mock.calls[0][2])
    },
  )
})

describe('customers multi-operation mutation tools isDestructive classification (#13893)', () => {
  it.each([
    'customers.manage_deal_comment',
    'customers.manage_deal_activity',
    'customers.manage_record_comment',
    'customers.manage_record_activity',
  ])('%s marks delete and malformed inputs as destructive while create/update are non-destructive', (name) => {
    const tool = findTool(name)
    expect(tool.isMutation).toBe(true)
    expect(typeof tool.isDestructive).toBe('function')
    const predicate = tool.isDestructive as (input: unknown) => boolean
    expect(predicate({ operation: 'delete' })).toBe(true)
    expect(predicate({ operation: 'create' })).toBe(false)
    expect(predicate({ operation: 'update' })).toBe(false)
    expect(predicate({ operation: 'unknown' })).toBe(true)
    expect(predicate({})).toBe(true)
    expect(predicate(null)).toBe(true)
    expect(predicate(undefined)).toBe(true)
  })
})
