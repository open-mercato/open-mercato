jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: jest.fn(async () => undefined),
  emitCrudUndoSideEffects: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (em: { findOne: (entity: unknown, filters: Record<string, unknown>) => Promise<unknown> }, entity: unknown, filters: Record<string, unknown>) => em.findOne(entity, filters)),
}))

import { LockMode } from '@mikro-orm/core'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { CustomerComment, CustomerEntity } from '../../data/entities'
import '../comments'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const commentId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const entityId = '77777777-7777-4777-8777-777777777777'
const currentVersion = new Date('2026-12-10T10:00:00.000Z')

function harness(options: { expected?: string } = {}) {
  const calls: string[] = []
  const entity = { id: entityId, kind: 'person', tenantId, organizationId }
  const comment = Object.assign(new CustomerComment(), {
    id: commentId, tenantId, organizationId, entity, deal: null, body: 'Original', authorUserId: userId, updatedAt: currentVersion,
  })
  const em = {
    findOne: jest.fn(async (type: unknown) => {
      if (type === CustomerComment) return comment
      if (type === CustomerEntity) return entity
      return null
    }),
    create: jest.fn((_type: unknown, data: Record<string, unknown>) => Object.assign(new CustomerComment(), { id: commentId, ...data })),
    persist: jest.fn(() => { calls.push('persist') }),
    remove: jest.fn(() => { calls.push('remove') }),
    flush: jest.fn(async () => { calls.push('flush') }),
    begin: jest.fn(async () => { calls.push('begin') }),
    commit: jest.fn(async () => { calls.push('commit') }),
    rollback: jest.fn(async () => { calls.push('rollback') }),
    fork: () => em,
  }
  const headers = new Headers()
  if (options.expected) headers.set(OPTIMISTIC_LOCK_HEADER_NAME, options.expected)
  const beforeTransactionalWrite = jest.fn(async () => {
    calls.push(`hook:body=${comment.body}`)
  })
  const ctx = {
    auth: { sub: userId, tenantId, orgId: organizationId },
    selectedOrganizationId: organizationId,
    organizationIds: [organizationId],
    request: new Request('http://localhost/api/customers/comments', { method: 'PUT', headers }),
    container: { resolve: (key: string) => (key === 'em' ? em : {}) },
    beforeTransactionalWrite,
  } as unknown as CommandRuntimeContext
  return { em, ctx, comment, calls, beforeTransactionalWrite }
}

const handler = (id: string) => commandRegistry.get(id) as CommandHandler

beforeEach(() => jest.clearAllMocks())

describe('customer comment writes run in one locked transaction', () => {
  it('update locks the row, calls beforeTransactionalWrite before mutating, then commits', async () => {
    const { ctx, em, comment, calls, beforeTransactionalWrite } = harness({ expected: currentVersion.toISOString() })
    await handler('customers.comments.update').execute({ id: commentId, body: 'Edited' }, ctx)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, CustomerComment, expect.objectContaining({ id: commentId }),
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }), expect.anything(),
    )
    expect(beforeTransactionalWrite).toHaveBeenCalledWith(em, { id: commentId, body: 'Edited' })
    expect(calls).toEqual(['begin', 'hook:body=Original', 'flush', 'commit'])
    expect(comment.body).toBe('Edited')
  })

  it('update with a stale expected version fails with 409 under the lock and rolls back', async () => {
    const { ctx, comment, calls, beforeTransactionalWrite } = harness({ expected: '2026-12-10T09:59:59.000Z' })
    await expect(
      handler('customers.comments.update').execute({ id: commentId, body: 'Lost update' }, ctx),
    ).rejects.toMatchObject({ status: 409 })

    expect(beforeTransactionalWrite).not.toHaveBeenCalled()
    expect(calls).toEqual(['begin', 'rollback'])
    expect(comment.body).toBe('Original')
  })

  it('update without an expected version keeps working (the check stays additive)', async () => {
    const { ctx, comment } = harness()
    await handler('customers.comments.update').execute({ id: commentId, body: 'No header' }, ctx)
    expect(comment.body).toBe('No header')
  })

  it('delete locks the row, calls beforeTransactionalWrite, removes and commits', async () => {
    const { ctx, em, calls, beforeTransactionalWrite } = harness({ expected: currentVersion.toISOString() })
    await handler('customers.comments.delete').execute({ id: commentId }, ctx)

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      em, CustomerComment, expect.objectContaining({ id: commentId }),
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }), expect.anything(),
    )
    expect(beforeTransactionalWrite).toHaveBeenCalledWith(em, { id: commentId })
    expect(calls).toEqual(['begin', 'hook:body=Original', 'remove', 'flush', 'commit'])
  })

  it('delete with a stale expected version fails with 409 and removes nothing', async () => {
    const { ctx, em, calls } = harness({ expected: '2026-12-10T09:59:59.000Z' })
    await expect(handler('customers.comments.delete').execute({ id: commentId }, ctx)).rejects.toMatchObject({ status: 409 })
    expect(em.remove).not.toHaveBeenCalled()
    expect(calls).toEqual(['begin', 'rollback'])
  })

  it('create runs beforeTransactionalWrite inside the insert transaction', async () => {
    const { ctx, em, calls, beforeTransactionalWrite } = harness()
    const input = { tenantId, organizationId, entityId, body: 'New' }
    await handler('customers.comments.create').execute(input, ctx)

    expect(beforeTransactionalWrite).toHaveBeenCalledWith(em, input)
    expect(calls).toEqual(['begin', 'hook:body=Original', 'persist', 'flush', 'commit'])
  })

  it('create rolls back when beforeTransactionalWrite fails', async () => {
    const { ctx, em, calls, beforeTransactionalWrite } = harness()
    beforeTransactionalWrite.mockRejectedValueOnce(new Error('caller write failed'))
    await expect(
      handler('customers.comments.create').execute({ tenantId, organizationId, entityId, body: 'New' }, ctx),
    ).rejects.toThrow('caller write failed')
    expect(em.persist).not.toHaveBeenCalled()
    expect(calls).toEqual(['begin', 'rollback'])
  })

  it.each(['customers.comments.update', 'customers.comments.delete'])('%s takes its undo snapshot inside the transaction', (id) => {
    expect(handler(id).prepareSnapshotInsideTransaction).toBe(true)
  })
})
