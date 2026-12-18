import type { EntityManager } from '@mikro-orm/postgresql'
import { createContainer } from 'awilix'
import type { CommandBus, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { getTransactionLifetime, onTransactionLifetimeComplete, type TransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerContactPoint } from '../../../data/entities'
import { bindContactPointTarget, bindReconcileTarget, executeInRouteTransaction } from '../routeExecution'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({ translate: (key: string) => key }) }))

const read = jest.mocked(findOneWithDecryption)
const scope = { tenantId: 'tenant', organizationId: 'org' }
const observed = '2026-10-10T00:00:00.000Z'
const newer = '2026-10-10T00:00:00.001Z'
const mismatch = { status: 409, body: { code: 'CONTACT_POINT_TARGET_MISMATCH' } }
const commandId = 'customers.contact_points.create'
const input = { entityId: 'parent', kind: 'email' as const }
const create = { operation: 'create' as const, guarded: { operation: 'create' as const, ...input }, ...scope }

function fixture() {
  const effects: string[] = []
  const saved = { projection: 'old', rows: [] as string[], logs: [] as string[] }
  let snapshot: typeof saved | null = null
  const em = {
    isInTransaction: () => snapshot !== null,
    begin: async () => { snapshot = structuredClone(saved) },
    flush: async () => undefined,
    commit: async () => { snapshot = null; effects.push('commit') },
    rollback: async () => { Object.assign(saved, snapshot); snapshot = null; effects.push('rollback') },
  } as unknown as EntityManager
  const ctx: CommandRuntimeContext = {
    auth: { sub: 'user', tenantId: scope.tenantId, orgId: scope.organizationId },
    container: createContainer(), organizationScope: null, organizationIds: ['org'], selectedOrganizationId: 'org',
    request: new Request('https://localhost/api/customers/contact-points', { method: 'POST' }),
  }
  return { em, ctx, saved, effects }
}

beforeEach(() => jest.clearAllMocks())

it('requires its own live EntityManager and exact transaction lifetime for every binding', async () => {
  const { em } = fixture()
  await withAtomicFlush(em, [async () => {
    const transactionLifetime = getTransactionLifetime(em)!
    const contact = bindContactPointTarget({ ...create, em, transactionLifetime })
    const reconcile = bindReconcileTarget({ entityId: 'parent', guardedKinds: ['phone'], em, transactionLifetime })
    for (const binding of [contact, reconcile]) {
      await expect(binding(fixture().em, input)).rejects.toThrow('route-owned transaction')
    }
    await expect(bindContactPointTarget({ ...create, em, transactionLifetime: {} as TransactionLifetime })(em, input))
      .rejects.toThrow('route-owned transaction')
  }], { transaction: true })
  await expect(bindContactPointTarget({ ...create, em, transactionLifetime: {} as TransactionLifetime })(em, input))
    .rejects.toThrow('route-owned transaction')
})

it('pins only create identity and operation while permitting value or primary rewrites', async () => {
  const { em } = fixture()
  await withAtomicFlush(em, [async () => {
    const transactionLifetime = getTransactionLifetime(em)!
    const binding = bindContactPointTarget({ ...create, em, transactionLifetime })
    for (const changed of [undefined, { ...input, entityId: 'other' }, { ...input, kind: 'phone' }, { ...input, operation: 'delete' }]) {
      await expect(binding(em, changed)).rejects.toMatchObject(mismatch)
    }
    await binding(em, { ...input, id: 'ignored', value: 'altered', isPrimary: true })
    await expect(bindContactPointTarget({ ...create, operation: 'delete', em, transactionLifetime })(em, input)).rejects.toMatchObject(mismatch)
    expect(read).not.toHaveBeenCalled()
  }], { transaction: true })
})

it.each(['update', 'delete'] as const)('pins the %s ID and compares the stored version under the lock, independently of client headers', async operation => {
  const { em } = fixture()
  await withAtomicFlush(em, [async () => {
    const binding = bindContactPointTarget({
      ...scope, em, transactionLifetime: getTransactionLifetime(em)!, operation, guarded: { operation, id: 'child' },
      observedUpdatedAt: new Date(observed),
    })
    await expect(binding(em, { id: 'other' })).rejects.toMatchObject(mismatch)
    expect(read).not.toHaveBeenCalled()
    read.mockResolvedValueOnce({ updatedAt: new Date(observed), deletedAt: null })
    await binding(em, { id: 'child', entityId: 'ignored', kind: 'phone', isPrimary: true })
    expect(read).toHaveBeenCalledWith(em, CustomerContactPoint, { ...scope, id: 'child' }, {
      fields: ['id', 'updatedAt', 'deletedAt'], refresh: true,
    }, scope)
    for (const row of [{ updatedAt: new Date(newer), deletedAt: null }, { updatedAt: new Date(newer), deletedAt: new Date() }]) {
      read.mockResolvedValueOnce(row)
      await expect(binding(em, { id: 'child' })).rejects.toMatchObject({
        status: 409, body: { code: 'optimistic_lock_conflict', currentUpdatedAt: newer, expectedUpdatedAt: observed },
      })
    }
    read.mockResolvedValueOnce(null)
    await expect(binding(em, { id: 'child' })).rejects.toMatchObject({ status: 404 })
  }], { transaction: true })
})

it('pins reconcile to the authorized record and nonempty subset that survived its guard', async () => {
  const { em } = fixture()
  await withAtomicFlush(em, [async () => {
    const guardedKinds: Array<'email' | 'phone'> = ['phone']
    const binding = bindReconcileTarget({ em, transactionLifetime: getTransactionLifetime(em)!, entityId: 'parent', guardedKinds })
    guardedKinds.push('email')
    for (const rewritten of [{ entityId: 'other', kinds: ['phone'] }, { entityId: 'parent', kinds: [] }, { entityId: 'parent', kinds: ['email', 'phone'] }]) {
      await expect(binding(em, rewritten)).rejects.toMatchObject(mismatch)
    }
    await binding(em, { entityId: 'parent', kinds: ['phone'] })
  }], { transaction: true })
})

it.each(['command', 'audit encryption', 'audit persistence', 'success'] as const)('runs domain and audit work in one transaction on %s', async failure => {
  const { em, ctx, saved, effects } = fixture()
  const logEntry = { id: 'log', undoToken: 'undo' }
  const execute = jest.fn(async (_commandId: string, args: { input: unknown; ctx: CommandRuntimeContext }) => {
    expect(args.ctx.transactionalEm).toBe(em)
    expect(args.ctx.transactionLifetime).toBe(getTransactionLifetime(em))
    expect(em.isInTransaction()).toBe(true)
    expect(args.ctx.request).toBe(ctx.request)
    await args.ctx.beforeTransactionalWrite!(em, args.input)
    onTransactionLifetimeComplete(em, outcome => { if (outcome === 'committed') effects.push('event') })
    saved.projection = 'new'
    saved.rows.push('child')
    if (failure === 'command' || failure === 'audit encryption') throw new Error(failure)
    saved.logs.push('log')
    if (failure === 'audit persistence') throw new Error(failure)
    return {
      result: { id: 'tentative' }, logEntry,
      ambient: { finalizedResult() {
        expect(em.isInTransaction()).toBe(false)
        effects.push('finalized')
        return { id: 'child' }
      } },
    }
  })
  const dispatch = async () => {
    const execution = await executeInRouteTransaction<typeof input, { id: string }>({
      em, ctx, input, commandId, commandBus: { execute } as unknown as CommandBus,
      bind: transactionLifetime => bindContactPointTarget({ ...create, em, transactionLifetime }),
    })
    effects.push('guard-one-' + execution.result.id, 'guard-two-' + execution.result.id)
    return execution
  }
  if (failure === 'success') {
    await expect(dispatch()).resolves.toEqual({ result: { id: 'child' }, logEntry })
    expect(effects).toEqual(['commit', 'event', 'finalized', 'guard-one-child', 'guard-two-child'])
    expect(saved).toEqual({ projection: 'new', rows: ['child'], logs: ['log'] })
  } else {
    await expect(dispatch()).rejects.toThrow(failure)
    expect(effects).toEqual(['rollback'])
    expect(saved).toEqual({ projection: 'old', rows: [], logs: [] })
  }
})
