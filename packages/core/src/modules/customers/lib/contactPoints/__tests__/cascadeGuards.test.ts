import type { EntityManager } from '@mikro-orm/postgresql'
import { asFunction, asValue, createContainer } from 'awilix'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { beginTransactionLifetime, completeTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { withParentContactTransaction } from '../bridge'
import { contactPointGuards } from '../cascadeGuards'

const parent = { id: 'person', kind: 'person' as const, tenantId: 'tenant', organizationId: 'org' }

it.each(['committed', 'rolled_back'] as const)('uses the parent connection for cascade guards and waits for the outer outcome (%s)', async (outcome) => {
  const requestEm = { getTransactionContext: () => undefined }
  const transaction = Symbol('savepoint')
  let guardTransaction: symbol | undefined
  const guardEm = {
    getTransactionContext: () => guardTransaction,
    resetTransactionContext: () => { guardTransaction = undefined },
  }
  const savepoint = {
    getTransactionContext: () => transaction,
    fork: jest.fn(({ keepTransactionContext }: { keepTransactionContext: boolean }) => {
      guardTransaction = keepTransactionContext ? transaction : undefined
      return guardEm
    }),
  }
  const outer = {
    transactional: (work: (em: typeof savepoint) => Promise<void>) => work(savepoint),
  } as unknown as EntityManager
  const validate = jest.fn()
  const afterSuccess = jest.fn()
  const dispose = jest.fn()
  const container = createContainer().register({
    em: asValue(requestEm),
    crudMutationGuardService: asFunction(({ em }: { em: EntityManager }) => ({
      validateMutation: async () => {
        validate(em.getTransactionContext(), getRequestScopeContainer()?.resolve('em'))
        return { ok: true, shouldRunAfterSuccess: true }
      },
      afterMutationSuccess: async ({ resourceId }: { resourceId: string }) => {
        afterSuccess(resourceId, em.getTransactionContext())
      },
    })).scoped().disposer(dispose),
  })
  const ctx: CommandRuntimeContext = {
    container,
    auth: { sub: 'user', tenantId: parent.tenantId, orgId: parent.organizationId },
    organizationScope: null, organizationIds: [parent.organizationId], selectedOrganizationId: parent.organizationId,
  }
  const lifetime = beginTransactionLifetime(outer)
  try {
    await withParentContactTransaction(outer, async (em) => {
      await contactPointGuards(em, ctx, parent).child({ operation: 'delete', id: 'point' })
    })
    expect(validate).toHaveBeenCalledWith(transaction, guardEm)
    expect(container.resolve('em')).toBe(requestEm)
    expect(afterSuccess).not.toHaveBeenCalled()
    expect(dispose).not.toHaveBeenCalled()
  } finally {
    await completeTransactionLifetime(outer, lifetime, outcome)
  }
  expect(dispose).toHaveBeenCalledTimes(1)
  expect(savepoint.getTransactionContext()).toBe(transaction)
  if (outcome === 'committed') {
    expect(afterSuccess).toHaveBeenCalledTimes(1)
    expect(afterSuccess).toHaveBeenCalledWith('point', undefined)
  } else {
    expect(afterSuccess).not.toHaveBeenCalled()
  }
})
