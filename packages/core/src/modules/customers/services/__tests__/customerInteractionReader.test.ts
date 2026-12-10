import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerEntity, CustomerInteraction, CustomerTodoLink } from '../../data/entities'
import { hydrateCanonicalInteractions, loadCustomerSummaries } from '../../lib/interactionReadModel'
import { customerInteractionReader } from '../customerInteractionReader'

jest.mock('@open-mercato/shared/lib/encryption/find')
jest.mock('../../lib/interactionReadModel')

const scope = { tenantId: 'tenant-1', organizationId: 'organization-1' }
const em = {} as EntityManager

function makeInteraction(overrides: Partial<CustomerInteraction> = {}): CustomerInteraction {
  return Object.assign(new CustomerInteraction(), {
    id: 'interaction-1',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    interactionType: 'task',
    status: 'planned',
    title: 'Call back',
    entity: Object.assign(new CustomerEntity(), { id: 'customer-1' }),
    ...overrides,
  })
}

function makeKyselyEm(rows: unknown[]) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const builder: Record<string, unknown> = {}
  for (const method of ['selectFrom', 'select', 'where', 'orderBy', 'limit']) {
    builder[method] = (...args: unknown[]) => {
      calls.push({ method, args })
      return builder
    }
  }
  builder.execute = async () => rows
  return { em: { getKysely: () => builder } as unknown as EntityManager, calls }
}

describe('customer interaction reader', () => {
  beforeEach(() => jest.resetAllMocks())

  describe('loadInteractionSnapshot', () => {
    it('reads the interaction in the caller scope and returns values without the entity', async () => {
      const interaction = makeInteraction()
      jest.mocked(findOneWithDecryption).mockResolvedValue(interaction)
      jest.mocked(hydrateCanonicalInteractions).mockResolvedValue([{
        id: 'interaction-1',
        entityId: 'customer-1',
        interactionType: 'task',
        status: 'planned',
        title: 'Call back',
        body: undefined,
        priority: 3,
        source: 'adapter:todo',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
        customValues: { severity: 'high' },
        authorName: 'Ada',
      }])

      const result = await customerInteractionReader.loadInteractionSnapshot(em, scope, 'interaction-1')

      expect(findOneWithDecryption).toHaveBeenCalledWith(
        em,
        CustomerInteraction,
        { id: 'interaction-1', ...scope, deletedAt: null },
        undefined,
        scope,
      )
      expect(hydrateCanonicalInteractions).toHaveBeenCalledWith(expect.objectContaining({
        em,
        auth: { tenantId: scope.tenantId, orgId: scope.organizationId },
        selectedOrganizationId: scope.organizationId,
        interactions: [interaction],
        enrich: false,
      }))
      expect(result).toEqual({
        id: 'interaction-1',
        entityId: 'customer-1',
        interactionType: 'task',
        status: 'planned',
        source: 'adapter:todo',
        title: 'Call back',
        body: null,
        priority: 3,
        updatedAt: '2026-01-02T00:00:00.000Z',
        customValues: { severity: 'high' },
      })
    })

    it('returns null without hydrating when the interaction is not visible in scope', async () => {
      jest.mocked(findOneWithDecryption).mockResolvedValue(null)

      await expect(customerInteractionReader.loadInteractionSnapshot(em, scope, 'interaction-1')).resolves.toBeNull()
      expect(hydrateCanonicalInteractions).not.toHaveBeenCalled()
    })

    it('returns null without a query when no id is given', async () => {
      await expect(customerInteractionReader.loadInteractionSnapshot(em, scope, null)).resolves.toBeNull()
      expect(findOneWithDecryption).not.toHaveBeenCalled()
    })
  })

  describe('findInteractionStatus', () => {
    it('returns only the id and status of a scoped, non-deleted interaction', async () => {
      jest.mocked(findOneWithDecryption).mockResolvedValue(makeInteraction({ status: 'done' }))

      const result = await customerInteractionReader.findInteractionStatus(em, scope, 'interaction-1')

      expect(findOneWithDecryption).toHaveBeenCalledWith(
        em,
        CustomerInteraction,
        { id: 'interaction-1', ...scope, deletedAt: null },
        undefined,
        scope,
      )
      expect(result).toEqual({ id: 'interaction-1', status: 'done' })
    })

    it('returns null when the interaction is missing', async () => {
      jest.mocked(findOneWithDecryption).mockResolvedValue(null)

      await expect(customerInteractionReader.findInteractionStatus(em, scope, 'interaction-1')).resolves.toBeNull()
    })
  })

  describe('loadInteractionSummaries', () => {
    it('narrows to the given organizations and attaches customer summaries', async () => {
      jest.mocked(findWithDecryption).mockResolvedValue([
        makeInteraction(),
        makeInteraction({ id: 'interaction-2', title: undefined, entity: 'customer-2' as unknown as CustomerEntity }),
      ])
      jest.mocked(loadCustomerSummaries).mockResolvedValue(new Map([
        ['customer-1', { id: 'customer-1', displayName: 'Ada Lovelace', kind: 'person' }],
      ]))

      const result = await customerInteractionReader.loadInteractionSummaries(
        em,
        { tenantId: scope.tenantId, organizationIds: ['organization-1', 'organization-2'] },
        ['interaction-1', 'interaction-2'],
      )

      expect(findWithDecryption).toHaveBeenCalledWith(
        em,
        CustomerInteraction,
        {
          id: { $in: ['interaction-1', 'interaction-2'] },
          tenantId: scope.tenantId,
          organizationId: { $in: ['organization-1', 'organization-2'] },
          deletedAt: null,
        },
        undefined,
        { tenantId: scope.tenantId, organizationId: null },
      )
      expect(loadCustomerSummaries).toHaveBeenCalledWith(em, ['customer-1', 'customer-2'], scope.tenantId, null)
      expect(result).toEqual([
        {
          id: 'interaction-1',
          entityId: 'customer-1',
          title: 'Call back',
          status: 'planned',
          interactionType: 'task',
          customer: { id: 'customer-1', displayName: 'Ada Lovelace', kind: 'person' },
        },
        {
          id: 'interaction-2',
          entityId: 'customer-2',
          title: null,
          status: 'planned',
          interactionType: 'task',
          customer: null,
        },
      ])
    })

    it('reads tenant-wide only when organizations are explicitly null', async () => {
      jest.mocked(findWithDecryption).mockResolvedValue([])
      jest.mocked(loadCustomerSummaries).mockResolvedValue(new Map())

      await customerInteractionReader.loadInteractionSummaries(
        em,
        { tenantId: scope.tenantId, organizationIds: null },
        ['interaction-1'],
      )

      expect(findWithDecryption).toHaveBeenCalledWith(
        em,
        CustomerInteraction,
        { id: { $in: ['interaction-1'] }, tenantId: scope.tenantId, deletedAt: null },
        undefined,
        { tenantId: scope.tenantId, organizationId: null },
      )
    })

    it('reads nothing for an empty organization list or an empty id list', async () => {
      await expect(customerInteractionReader.loadInteractionSummaries(
        em,
        { tenantId: scope.tenantId, organizationIds: [] },
        ['interaction-1'],
      )).resolves.toEqual([])
      await expect(customerInteractionReader.loadInteractionSummaries(
        em,
        { tenantId: scope.tenantId, organizationIds: null },
        [],
      )).resolves.toEqual([])
      expect(findWithDecryption).not.toHaveBeenCalled()
    })
  })

  describe('findTodoLink', () => {
    it('returns the scoped link as values with the customer id', async () => {
      const createdAt = new Date('2026-01-03T00:00:00.000Z')
      jest.mocked(findOneWithDecryption).mockResolvedValue(Object.assign(new CustomerTodoLink(), {
        id: 'link-1',
        todoId: 'todo-1',
        todoSource: 'example:todo',
        createdAt,
        entity: Object.assign(new CustomerEntity(), { id: 'customer-1' }),
      }))

      const result = await customerInteractionReader.findTodoLink(em, scope, {
        todoId: 'todo-1',
        todoSource: 'example:todo',
      })

      expect(findOneWithDecryption).toHaveBeenCalledWith(
        em,
        CustomerTodoLink,
        { todoId: 'todo-1', todoSource: 'example:todo', ...scope },
        undefined,
        scope,
      )
      expect(result).toEqual({
        id: 'link-1',
        entityId: 'customer-1',
        todoId: 'todo-1',
        createdByUserId: null,
        createdAt,
      })
    })

    it('returns null when the link is missing', async () => {
      jest.mocked(findOneWithDecryption).mockResolvedValue(null)

      await expect(customerInteractionReader.findTodoLink(em, scope, {
        todoId: 'todo-1',
        todoSource: 'example:todo',
      })).resolves.toBeNull()
    })
  })

  describe('listTodoLinks', () => {
    it('reads one scoped page ordered by creation time and id', async () => {
      const { em: kyselyEm, calls } = makeKyselyEm([
        { id: 'link-1', entityId: 'customer-1', todoId: 'todo-1', createdByUserId: null, createdAt: '2026-01-03T00:00:00.000Z' },
      ])

      const result = await customerInteractionReader.listTodoLinks(kyselyEm, scope, {
        todoSource: 'example:todo',
        limit: 51,
      })

      expect(calls).toEqual(expect.arrayContaining([
        { method: 'selectFrom', args: ['customer_todo_links'] },
        { method: 'where', args: ['tenant_id', '=', scope.tenantId] },
        { method: 'where', args: ['organization_id', '=', scope.organizationId] },
        { method: 'where', args: ['todo_source', '=', 'example:todo'] },
        { method: 'orderBy', args: ['created_at', 'asc'] },
        { method: 'orderBy', args: ['id', 'asc'] },
        { method: 'limit', args: [51] },
      ]))
      expect(calls.filter((call) => call.method === 'where')).toHaveLength(3)
      expect(result).toEqual([{
        id: 'link-1',
        entityId: 'customer-1',
        todoId: 'todo-1',
        createdByUserId: null,
        createdAt: new Date('2026-01-03T00:00:00.000Z'),
      }])
    })

    it('adds the keyset predicate when a cursor is given', async () => {
      const { em: kyselyEm, calls } = makeKyselyEm([])

      await customerInteractionReader.listTodoLinks(kyselyEm, scope, {
        todoSource: 'example:todo',
        limit: 10,
        after: { createdAt: new Date('2026-01-03T00:00:00.000Z'), id: 'link-1' },
      })

      const whereCalls = calls.filter((call) => call.method === 'where')
      expect(whereCalls).toHaveLength(4)
      expect(typeof whereCalls[3].args[0]).toBe('function')
    })

    it('returns no rows for a non-positive limit', async () => {
      const { em: kyselyEm, calls } = makeKyselyEm([])

      await expect(customerInteractionReader.listTodoLinks(kyselyEm, scope, {
        todoSource: 'example:todo',
        limit: 0,
      })).resolves.toEqual([])
      expect(calls).toHaveLength(0)
    })

    it('rejects an entity manager without Kysely instead of reporting an empty page', async () => {
      await expect(customerInteractionReader.listTodoLinks(em, scope, {
        todoSource: 'example:todo',
        limit: 10,
      })).rejects.toThrow('[internal] customerInteractionReader.listTodoLinks requires an entity manager with a Kysely client')
    })
  })
})
