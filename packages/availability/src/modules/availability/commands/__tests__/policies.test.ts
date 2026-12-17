jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/runCrudCommandWrite', () => ({
  runCrudCommandWrite: jest.fn(async (opts: { phases: Array<(args: { em: unknown }) => void> }) => {
    for (const phase of opts.phases) phase({ em: { persist: () => {} } })
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudUndoSideEffects: jest.fn(async () => {}),
  }
})

type FindOneDelegate = { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> }
const findOneWithDecryptionMock = jest.fn(
  async (em: FindOneDelegate, entity: unknown, where: unknown, options?: unknown, _scope?: unknown) =>
    em.findOne(entity, where, options),
)
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: Parameters<typeof findOneWithDecryptionMock>) => findOneWithDecryptionMock(...args),
}))

const findCatalogTargetIssueMock = jest.fn(async (..._args: unknown[]): Promise<string | null> => null)
jest.mock('../../lib/catalogTarget', () => ({
  findCatalogTargetIssue: (...args: unknown[]) => findCatalogTargetIssueMock(...args),
}))

import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import { AvailabilityPolicy } from '../../data/entities'
import { createPolicyCommand, updatePolicyCommand, deletePolicyCommand } from '../policies'

const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '11111111-1111-4111-8111-111111111111'
const PRODUCT_ID = '44444444-4444-4444-8444-444444444444'
const VARIANT_ID = '33333333-3333-4333-8333-333333333333'
const POLICY_ID = '55555555-5555-4555-8555-555555555555'
const LOGGED_UPDATED_AT = '2026-01-01T00:00:00.000Z'
const NEWER_UPDATED_AT = '2026-01-02T00:00:00.000Z'

class ProductInventoryProfileStub {}

type ContainerOptions = {
  profileRow?: object | null
  wmsEnabled?: boolean
  policyRecord?: AvailabilityPolicy | null
}

function makeCtx(options: ContainerOptions = {}) {
  const findOne = jest.fn(async (entity: unknown) => {
    if (entity === ProductInventoryProfileStub) return options.profileRow ?? null
    if (entity === AvailabilityPolicy) return options.policyRecord ?? null
    return null
  })
  const flush = jest.fn<Promise<void>, []>(async () => {})
  const tx = { findOne, flush }
  const em = {
    ...tx,
    begin: jest.fn(async () => {}),
    commit: jest.fn(async () => {}),
    rollback: jest.fn(async () => {}),
    fork: () => em,
    transactional: async (work: (tx: unknown) => Promise<unknown>) => work(tx),
  }
  const dataEngine = { markOrmEntityChange: jest.fn() }
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'dataEngine') return dataEngine
      if (name === 'ProductInventoryProfile' && options.wmsEnabled) return ProductInventoryProfileStub
      throw new Error(`not registered: ${name}`)
    },
  }
  const ctx = {
    container,
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
  } as unknown as CommandRuntimeContext
  return { ctx, em, tx, findOne, flush, dataEngine }
}

function createdRecord(): AvailabilityPolicy {
  const mocked = runCrudCommandWrite as jest.Mock
  const call = mocked.mock.calls[mocked.mock.calls.length - 1][0] as {
    sideEffect: () => { entity: AvailabilityPolicy }
  }
  return call.sideEffect().entity
}

function makePolicyRecord(): AvailabilityPolicy {
  const record = new AvailabilityPolicy()
  record.id = POLICY_ID
  record.organizationId = ORG_ID
  record.tenantId = TENANT_ID
  record.productId = PRODUCT_ID
  record.isStockManaged = true
  record.isActive = true
  record.createdAt = new Date(LOGGED_UPDATED_AT)
  record.updatedAt = new Date(LOGGED_UPDATED_AT)
  return record
}

function makeSnapshot() {
  return {
    id: POLICY_ID,
    organizationId: ORG_ID,
    tenantId: TENANT_ID,
    storeId: null,
    productId: PRODUCT_ID,
    variantId: null,
    isStockManaged: true,
    allowBackorder: false,
    backorderLeadTimeDays: null,
    preorderReleaseAt: null,
    lowStockThreshold: null,
    minOrderQuantity: null,
    maxOrderQuantity: null,
    quantityIncrement: null,
    hideWhenOutOfStock: false,
    isActive: true,
    createdAt: LOGGED_UPDATED_AT,
    updatedAt: LOGGED_UPDATED_AT,
  }
}

function makeLogEntry(undo: Record<string, unknown>) {
  return { commandPayload: { undo } } as unknown as Parameters<NonNullable<typeof createPolicyCommand.undo>>[0]['logEntry']
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('availability.policies.create — isStockManaged inherits unless set (§5.2)', () => {
  it('stores null (inherit) for a store-default row created without an explicit choice', async () => {
    const { ctx, findOne } = makeCtx({ wmsEnabled: true, profileRow: { id: 'profile-1' } })
    await createPolicyCommand.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, lowStockThreshold: 5 }, ctx)
    expect(createdRecord().isStockManaged).toBeNull()
    expect(findOne).not.toHaveBeenCalled()
  })

  it('stores null (inherit) for a product row created without an explicit choice, leaving the module default dynamic', async () => {
    const { ctx } = makeCtx({ wmsEnabled: true, profileRow: { id: 'profile-1' } })
    await createPolicyCommand.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, productId: PRODUCT_ID, variantId: VARIANT_ID }, ctx)
    expect(createdRecord().isStockManaged).toBeNull()
  })

  it('keeps an explicit isStockManaged value', async () => {
    const { ctx } = makeCtx({ wmsEnabled: true, profileRow: { id: 'profile-1' } })
    await createPolicyCommand.execute(
      { tenantId: TENANT_ID, organizationId: ORG_ID, productId: PRODUCT_ID, isStockManaged: false },
      ctx,
    )
    expect(createdRecord().isStockManaged).toBe(false)
  })

  it('keeps an explicit false on a store-default row', async () => {
    const { ctx } = makeCtx()
    await createPolicyCommand.execute({ tenantId: TENANT_ID, organizationId: ORG_ID, isStockManaged: false }, ctx)
    expect(createdRecord().isStockManaged).toBe(false)
  })
})

describe('availability.policies — catalog target (#6805)', () => {
  it('rejects creating a policy for a variant of another product with a 400 and writes nothing', async () => {
    findCatalogTargetIssueMock.mockResolvedValueOnce('variantProductMismatch')
    const { ctx } = makeCtx()

    await expect(
      createPolicyCommand.execute(
        { tenantId: TENANT_ID, organizationId: ORG_ID, productId: PRODUCT_ID, variantId: VARIANT_ID },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 400, body: { error: 'The variant does not belong to the selected product' } })
    expect(runCrudCommandWrite).not.toHaveBeenCalled()
    expect(findCatalogTargetIssueMock).toHaveBeenCalledWith(
      expect.anything(),
      ctx.container,
      { tenantId: TENANT_ID, organizationId: ORG_ID, productId: PRODUCT_ID, variantId: VARIANT_ID },
      { checkProduct: false },
    )
  })

  it('rejects an unknown variant on update, checked against the merged product', async () => {
    findCatalogTargetIssueMock.mockResolvedValueOnce('variantNotFound')
    const { ctx, em, flush, dataEngine } = makeCtx({ policyRecord: makePolicyRecord() })

    await expect(
      updatePolicyCommand.execute({ id: POLICY_ID, variantId: VARIANT_ID }, ctx),
    ).rejects.toMatchObject({ status: 400, body: { error: 'No such variant' } })
    expect(findCatalogTargetIssueMock).toHaveBeenCalledWith(
      expect.anything(),
      ctx.container,
      { tenantId: TENANT_ID, organizationId: ORG_ID, productId: PRODUCT_ID, variantId: VARIANT_ID },
      { checkProduct: false },
    )
    expect(flush).not.toHaveBeenCalled()
    expect(em.rollback).toHaveBeenCalledTimes(1)
    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('skips the catalog lookup on an update that leaves the target unchanged', async () => {
    const { ctx } = makeCtx({ policyRecord: makePolicyRecord() })

    await updatePolicyCommand.execute({ id: POLICY_ID, lowStockThreshold: 4 }, ctx)

    expect(findCatalogTargetIssueMock).not.toHaveBeenCalled()
  })

  it('validates a different catalog target in the undo transaction before restoring it', async () => {
    const record = makePolicyRecord()
    const { ctx, flush, tx } = makeCtx({ policyRecord: record })
    const after = makeSnapshot()
    const before = { ...after, variantId: VARIANT_ID }

    await updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before, after }) } as never)

    expect(findCatalogTargetIssueMock).toHaveBeenCalledWith(tx, ctx.container, before, { checkProduct: false })
    expect(record.variantId).toBe(VARIANT_ID)
    expect(flush).toHaveBeenCalledTimes(1)
    expect(emitCrudUndoSideEffects).toHaveBeenCalledTimes(1)
  })

  it('leaves the policy untouched when the prior catalog target fails validation', async () => {
    findCatalogTargetIssueMock.mockResolvedValueOnce('variantNotFound')
    const record = makePolicyRecord()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    const after = makeSnapshot()
    const before = { ...after, variantId: VARIANT_ID }
    record.variantId = after.variantId

    await expect(
      updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before, after }) } as never),
    ).rejects.toMatchObject({ status: 400, body: { error: 'No such variant' } })

    expect(record.variantId).toBeNull()
    expect(record.updatedAt.toISOString()).toBe(LOGGED_UPDATED_AT)
    expect(flush).not.toHaveBeenCalled()
    expect(emitCrudUndoSideEffects).not.toHaveBeenCalled()
  })
})

describe('availability.policies.update — transactional snapshots', () => {
  it('locks the scoped row before calling the write hook and emits effects after commit', async () => {
    const record = makePolicyRecord()
    const { ctx, em, findOne, flush, dataEngine } = makeCtx({ policyRecord: record })
    const input = { id: POLICY_ID, lowStockThreshold: 4 }
    const beforeTransactionalWrite = jest.fn(async () => {
      expect(record.lowStockThreshold).toBeUndefined()
    })

    const result = await updatePolicyCommand.execute(input, { ...ctx, beforeTransactionalWrite })

    expect(findOne).toHaveBeenCalledWith(
      AvailabilityPolicy,
      { id: POLICY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE },
    )
    expect(beforeTransactionalWrite).toHaveBeenCalledWith(em, input)
    const writeOrder = [em.begin, findOne, beforeTransactionalWrite, flush, em.commit, dataEngine.markOrmEntityChange]
      .map((mock) => mock.mock.invocationCallOrder[0])
    expect(writeOrder).not.toContain(undefined)
    expect(writeOrder).toEqual([...writeOrder].sort((left, right) => left - right))
    record.lowStockThreshold = 8
    expect(await updatePolicyCommand.captureAfter!(input, result, ctx)).toMatchObject({ lowStockThreshold: 4 })
  })
})

describe('availability.policies — malformed id (#6808)', () => {
  it('returns the existing missing-ID error before opening an update transaction', async () => {
    const { ctx, em } = makeCtx()

    await expect(updatePolicyCommand.execute({ lowStockThreshold: 1 } as never, ctx)).rejects.toMatchObject({
      status: 400,
      body: { error: 'Availability policy ID is required' },
    })
    expect(em.begin).not.toHaveBeenCalled()
  })

  it('does not query the database with a non-UUID id when preparing an update or delete', async () => {
    const { ctx, findOne } = makeCtx({ policyRecord: makePolicyRecord() })

    await expect(updatePolicyCommand.prepare!({ id: 'abc' } as never, ctx)).resolves.toEqual({ before: null })
    await expect(
      deletePolicyCommand.prepare!({ id: 'abc', organizationId: ORG_ID, tenantId: TENANT_ID }, ctx),
    ).resolves.toEqual({ before: null })
    expect(findOne).not.toHaveBeenCalled()
  })

  it('rejects the non-UUID id at validation, never reaching the database', async () => {
    const { ctx, findOne } = makeCtx({ policyRecord: makePolicyRecord() })

    await expect(updatePolicyCommand.execute({ id: 'abc', lowStockThreshold: 1 } as never, ctx)).rejects.toBeInstanceOf(
      Error,
    )
    expect(findOne).not.toHaveBeenCalled()
  })
})

describe('availability.policies undo — duplicate target maps to 409', () => {
  function uniqueViolation() {
    return Object.assign(new Error('duplicate key value violates unique constraint "availability_policies_scope_target_unique"'), {
      code: '23505',
      constraint: 'availability_policies_scope_target_unique',
    })
  }

  it('undoing an update that collides with a newer policy throws a 409 conflict, not a raw DB error', async () => {
    const record = makePolicyRecord()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    flush.mockRejectedValueOnce(uniqueViolation())
    await expect(
      updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before: makeSnapshot(), after: makeSnapshot() }) } as never),
    ).rejects.toMatchObject({ status: 409 })
    expect(emitCrudUndoSideEffects).not.toHaveBeenCalled()
  })

  it('undoing a delete when a replacement policy now owns the target throws a 409 conflict', async () => {
    const record = makePolicyRecord()
    record.deletedAt = new Date()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    flush.mockRejectedValueOnce(uniqueViolation())
    await expect(
      deletePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before: makeSnapshot() }) } as never),
    ).rejects.toMatchObject({ status: 409 })
    expect(emitCrudUndoSideEffects).not.toHaveBeenCalled()
  })

  it('rethrows unrelated flush errors unchanged', async () => {
    const record = makePolicyRecord()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    const failure = new Error('connection lost')
    flush.mockRejectedValueOnce(failure)
    await expect(
      updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before: makeSnapshot(), after: makeSnapshot() }) } as never),
    ).rejects.toBe(failure)
  })
})

describe('availability.policies undo — emits availability.policy.* side effects', () => {
  function expectUndoEmit(action: 'created' | 'updated' | 'deleted') {
    const mocked = emitCrudUndoSideEffects as jest.Mock
    expect(mocked).toHaveBeenCalledTimes(1)
    const [opts] = mocked.mock.calls[0] as [{ action: string; identifiers: { id: string }; events: { module: string; entity: string } }]
    expect(opts.action).toBe(action)
    expect(opts.identifiers.id).toBe(POLICY_ID)
    expect(opts.events).toEqual(expect.objectContaining({ module: 'availability', entity: 'policy' }))
  }

  it('undoing a create soft-deletes the row and emits deleted', async () => {
    const record = makePolicyRecord()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    await createPolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ after: makeSnapshot() }) } as never)
    expect(record.deletedAt).toBeInstanceOf(Date)
    expect(flush).toHaveBeenCalled()
    expectUndoEmit('deleted')
  })

  it('undoing an update restores the snapshot and emits updated', async () => {
    const record = makePolicyRecord()
    const { ctx } = makeCtx({ policyRecord: record })
    await updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before: { ...makeSnapshot(), isStockManaged: null }, after: makeSnapshot() }) } as never)
    expect(findCatalogTargetIssueMock).not.toHaveBeenCalled()
    expect(record.isStockManaged).toBeNull()
    expectUndoEmit('updated')
  })

  it('undoing a delete restores the row and emits created', async () => {
    const record = makePolicyRecord()
    record.deletedAt = new Date()
    const { ctx } = makeCtx({ policyRecord: record })
    await deletePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before: makeSnapshot() }) } as never)
    expect(record.deletedAt).toBeNull()
    expectUndoEmit('created')
  })
})

describe('availability.policies undo — refuses when the policy changed after the logged action', () => {
  const undoConflict = { status: 409, body: expect.objectContaining({ code: 'availability.policies.errors.undoConflict' }) }

  function changedByLaterCommand(): AvailabilityPolicy {
    const record = makePolicyRecord()
    record.isActive = false
    record.updatedAt = new Date(NEWER_UPDATED_AT)
    return record
  }

  it('undoing an update keeps a later deactivation by another actor and writes nothing', async () => {
    const record = changedByLaterCommand()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    const before = { ...makeSnapshot(), minOrderQuantity: null }
    const after = { ...makeSnapshot(), minOrderQuantity: 5 }
    await expect(
      updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before, after }) } as never),
    ).rejects.toMatchObject(undoConflict)
    expect(record.isActive).toBe(false)
    expect(record.updatedAt.toISOString()).toBe(NEWER_UPDATED_AT)
    expect(flush).not.toHaveBeenCalled()
    expect(emitCrudUndoSideEffects).not.toHaveBeenCalled()
  })

  it('undoing an update of a policy deleted since refuses instead of rewriting the deleted row', async () => {
    const record = makePolicyRecord()
    record.deletedAt = new Date(NEWER_UPDATED_AT)
    const { ctx, flush } = makeCtx({ policyRecord: record })
    await expect(
      updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before: makeSnapshot(), after: makeSnapshot() }) } as never),
    ).rejects.toMatchObject(undoConflict)
    expect(flush).not.toHaveBeenCalled()
  })

  it('undoing an update without a logged after snapshot refuses', async () => {
    const record = makePolicyRecord()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    await expect(
      updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before: makeSnapshot() }) } as never),
    ).rejects.toMatchObject(undoConflict)
    expect(flush).not.toHaveBeenCalled()
  })

  it('undoing an unchanged update reads the row under a write lock and restores it', async () => {
    const record = makePolicyRecord()
    const { ctx, findOne, flush } = makeCtx({ policyRecord: record })
    const before = { ...makeSnapshot(), minOrderQuantity: null }
    const after = { ...makeSnapshot(), minOrderQuantity: 5 }
    record.minOrderQuantity = 5
    await updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before, after }) } as never)
    expect(findOne).toHaveBeenCalledWith(
      AvailabilityPolicy,
      expect.objectContaining({ id: POLICY_ID, tenantId: TENANT_ID, organizationId: ORG_ID }),
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }),
    )
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      AvailabilityPolicy,
      expect.objectContaining({ id: POLICY_ID, tenantId: TENANT_ID, organizationId: ORG_ID }),
      expect.objectContaining({ lockMode: LockMode.PESSIMISTIC_WRITE }),
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(record.minOrderQuantity).toBeNull()
    expect(flush).toHaveBeenCalled()
  })

  it('undoing an earlier update after the later one was undone succeeds although updatedAt moved on', async () => {
    const record = makePolicyRecord()
    record.minOrderQuantity = 5
    record.updatedAt = new Date(NEWER_UPDATED_AT)
    const { ctx, flush } = makeCtx({ policyRecord: record })
    const before = { ...makeSnapshot(), minOrderQuantity: null }
    const after = { ...makeSnapshot(), minOrderQuantity: 5 }
    await updatePolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ before, after }) } as never)
    expect(record.minOrderQuantity).toBeNull()
    expect(flush).toHaveBeenCalled()
  })

  it('undoing a create keeps a policy another actor edited since and does not delete it', async () => {
    const record = changedByLaterCommand()
    const { ctx, flush } = makeCtx({ policyRecord: record })
    await expect(
      createPolicyCommand.undo!({ input: {}, ctx, logEntry: makeLogEntry({ after: makeSnapshot() }) } as never),
    ).rejects.toMatchObject(undoConflict)
    expect(record.deletedAt ?? null).toBeNull()
    expect(flush).not.toHaveBeenCalled()
    expect(emitCrudUndoSideEffects).not.toHaveBeenCalled()
  })
})
