// Release 4 PLAN.md Step 6.4 — unit coverage for `commands/codes.ts`'s Code CRUD commands
// (`promotions.code.{create,update,delete}`), the piece Step 6.2 left unbuilt (it only
// covered `reserve`/`release`/`use`). Same hand-built, in-memory fake `EntityManager`
// style as `lib/__tests__/code-service.test.ts` — `withAtomicFlush`'s transaction path
// (begin/commit/rollback/isInTransaction) is already proven against this exact fake shape
// by that suite's `useCode` coverage.

import { randomUUID } from 'crypto'
import { ZodError } from 'zod'
import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { Code, CodeUsage, GeneratedCode } from '../../data/entities'
import { createCodeCommand, updateCodeCommand, deleteCodeCommand } from '../codes'
import { resolveCodeByString } from '../../lib/code-service'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback?: string) => fallback ?? _key }),
}))

const TENANT = 'tenant-1'
const ORG = 'org-1'

type Row = Record<string, unknown>

function matchesWhere(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, condition]) => {
    const value = row[key]
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const cond = condition as Row
      if ('$in' in cond) return Array.isArray(cond.$in) && (cond.$in as unknown[]).includes(value)
    }
    if (condition === null) return value === null || value === undefined
    return value === condition
  })
}

type FakeEm = {
  findOne: (entity: Function, where: Row) => Promise<Row | null>
  find: (entity: Function, where: Row) => Promise<Row[]>
  create: (entity: Function, data: Row) => Row
  persist: (row: Row) => void
  remove: (row: Row) => void
  flush: () => Promise<void>
  nativeUpdate: (entity: Function, where: Row, data: Row) => Promise<number>
  begin: () => Promise<void>
  commit: () => Promise<void>
  rollback: () => Promise<void>
  isInTransaction: () => boolean
  fork: () => FakeEm
}

function createFakeEm(): { em: FakeEm; tables: Map<Function, Row[]> } {
  const tables = new Map<Function, Row[]>()
  let inTransaction = false
  let pendingCreates: Array<{ entity: Function; row: Row }> = []
  let pendingRemovals: Array<{ entity: Function; row: Row }> = []

  function tableFor(entity: Function): Row[] {
    let rows = tables.get(entity)
    if (!rows) {
      rows = []
      tables.set(entity, rows)
    }
    return rows
  }

  const em: FakeEm = {
    findOne: async (entity, where) => tableFor(entity).find((row) => matchesWhere(row, where)) ?? null,
    find: async (entity, where) => tableFor(entity).filter((row) => matchesWhere(row, where)),
    create: (entity, data) => {
      const row: Row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), deletedAt: null, ...data }
      pendingCreates.push({ entity, row })
      return row
    },
    persist: () => {},
    remove: (row) => {
      for (const rows of tables.values()) {
        const idx = rows.indexOf(row)
        if (idx >= 0) {
          pendingRemovals.push({ entity: [...tables.entries()].find(([, v]) => v === rows)![0], row })
        }
      }
    },
    flush: async () => {
      const toApply = pendingCreates
      pendingCreates = []
      for (const { entity, row } of toApply) tableFor(entity).push(row)
      const toRemove = pendingRemovals
      pendingRemovals = []
      for (const { entity, row } of toRemove) {
        const rows = tableFor(entity)
        const idx = rows.indexOf(row)
        if (idx >= 0) rows.splice(idx, 1)
      }
    },
    nativeUpdate: async (entity, where, data) => {
      const rows = tableFor(entity).filter((row) => matchesWhere(row, where))
      for (const row of rows) Object.assign(row, data)
      return rows.length
    },
    begin: async () => {
      inTransaction = true
    },
    commit: async () => {
      inTransaction = false
    },
    rollback: async () => {
      inTransaction = false
    },
    isInTransaction: () => inTransaction,
    fork: () => em,
  }
  return { em, tables }
}

function seedCode(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    name: 'Test code',
    type: 'static',
    code: 'SAVE10',
    prefix: null,
    suffix: null,
    length: null,
    amount: null,
    generated: 0,
    used: 0,
    usage: 'unlimited',
    usageAmount: null,
    usagePerCustomer: null,
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    ...overrides,
  }
  const rows = tables.get(Code) ?? []
  rows.push(row)
  tables.set(Code, rows)
  return row
}

function seedGeneratedCode(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    code: `GEN-${randomUUID().slice(0, 8)}`,
    active: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
  const rows = tables.get(GeneratedCode) ?? []
  rows.push(row)
  tables.set(GeneratedCode, rows)
  return row
}

function seedCodeUsage(tables: Map<Function, Row[]>, overrides: Partial<Row> = {}): Row {
  const row: Row = {
    id: randomUUID(),
    organizationId: ORG,
    tenantId: TENANT,
    codeId: randomUUID(),
    cartId: randomUUID(),
    orderId: null,
    generatedCodeId: null,
    customerId: null,
    usedAt: new Date(),
    revertedAt: null,
    ...overrides,
  }
  const rows = tables.get(CodeUsage) ?? []
  rows.push(row)
  tables.set(CodeUsage, rows)
  return row
}

type FakeResolve = {
  dataEngine: { markOrmEntityChange: jest.Mock }
  promotionCodeGenerationService?: { triggerGeneration: jest.Mock }
}

function fakeCtx(em: FakeEm, resolve: FakeResolve, authOverrides: Partial<{ tenantId: string | null; orgId: string | null }> = {}): CommandRuntimeContext {
  const container = {
    resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'dataEngine') return resolve.dataEngine
      if (name === 'promotionCodeGenerationService') {
        if (!resolve.promotionCodeGenerationService) throw new Error('[internal] not registered: promotionCodeGenerationService')
        return resolve.promotionCodeGenerationService
      }
      throw new Error(`[internal] unexpected DI resolve in test: ${name}`)
    },
  }
  return {
    container: container as unknown as CommandRuntimeContext['container'],
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG, isSuperAdmin: false, ...authOverrides } as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: null,
    transactionalEm: undefined,
  }
}

function fakeDataEngine() {
  return { markOrmEntityChange: jest.fn() }
}

describe('promotions.code.create command', () => {
  it('creates a static code and does not trigger generation', async () => {
    const { em } = createFakeEm()
    const dataEngine = fakeDataEngine()
    const triggerGeneration = jest.fn(async () => ({ jobId: 'job-1' }))
    const ctx = fakeCtx(em, { dataEngine, promotionCodeGenerationService: { triggerGeneration } })

    const result = await createCodeCommand.execute(
      { name: 'Launch promo', type: 'static', code: 'LAUNCH10', usage: 'unlimited', active: true } as any,
      ctx,
    )

    expect(result.codeId).toBeDefined()
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'created' }))
    expect(triggerGeneration).not.toHaveBeenCalled()
  })

  it('creates a dynamic code and triggers generation with the new codeId and actor scope', async () => {
    const { em } = createFakeEm()
    const dataEngine = fakeDataEngine()
    const triggerGeneration = jest.fn(async () => ({ jobId: 'job-1' }))
    const ctx = fakeCtx(em, { dataEngine, promotionCodeGenerationService: { triggerGeneration } })

    const result = await createCodeCommand.execute(
      { name: 'Dynamic pool', type: 'dynamic', amount: 100, length: 8, usage: 'unlimited', active: true } as any,
      ctx,
    )

    expect(triggerGeneration).toHaveBeenCalledWith(result.codeId, { tenantId: TENANT, organizationId: ORG })
  })

  it('does not fail the create when triggering generation throws', async () => {
    const { em } = createFakeEm()
    const dataEngine = fakeDataEngine()
    const triggerGeneration = jest.fn(async () => {
      throw new Error('queue unreachable')
    })
    const ctx = fakeCtx(em, { dataEngine, promotionCodeGenerationService: { triggerGeneration } })

    const result = await createCodeCommand.execute(
      { name: 'Dynamic pool', type: 'dynamic', amount: 100, length: 8, usage: 'unlimited', active: true } as any,
      ctx,
    )

    expect(result.codeId).toBeDefined()
  })

  it('fails closed with 400 when the actor carries no tenant/organization scope', async () => {
    const { em } = createFakeEm()
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine }, { tenantId: null, orgId: null })

    await expect(
      createCodeCommand.execute({ name: 'X', type: 'static', code: 'X', usage: 'unlimited', active: true } as any, ctx),
    ).rejects.toMatchObject({ status: 400 })
  })

  it('stores a lowercase-typed code upper-cased and resolves it by either casing (QA F9 live repro, end-to-end)', async () => {
    const { em, tables } = createFakeEm()
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    const result = await createCodeCommand.execute(
      { name: 'Summer promo', type: 'static', code: 'summer10', usage: 'unlimited', active: true } as any,
      ctx,
    )

    const stored = tables.get(Code)!.find((row) => row.id === result.codeId)
    expect(stored?.code).toBe('SUMMER10')

    const scope = { tenantId: TENANT, organizationId: ORG }
    const resolvedLower = await resolveCodeByString(em as unknown as import('@mikro-orm/postgresql').EntityManager, 'summer10', scope)
    const resolvedUpper = await resolveCodeByString(em as unknown as import('@mikro-orm/postgresql').EntityManager, 'SUMMER10', scope)

    expect(resolvedLower?.code.id).toBe(result.codeId)
    expect(resolvedUpper?.code.id).toBe(result.codeId)
  })

  async function runLoggedCreate(em: FakeEm, data: Row) {
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })
    const result = await createCodeCommand.execute(data as any, ctx)
    const after = await createCodeCommand.captureAfter!(data as any, result, ctx)
    const logEntry = await createCodeCommand.buildLog!({
      input: data as any,
      result,
      ctx,
      snapshots: { after },
    })
    const undo = () =>
      createCodeCommand.undo!({
        logEntry: { commandPayload: logEntry!.payload } as any,
        ctx,
        input: {} as any,
      })
    return { codeId: result.codeId, dataEngine, undo }
  }

  it('undo removes an unredeemed code and locks it inside its transaction', async () => {
    const { em, tables } = createFakeEm()
    const { codeId, dataEngine, undo } = await runLoggedCreate(em, {
      name: 'Disposable code',
      type: 'static',
      code: 'DISP10',
      usage: 'unlimited',
      active: true,
    })
    const baseFindOne = em.findOne
    const codeReads: Array<{ where: Row; options: unknown; inTransaction: boolean }> = []
    em.findOne = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === Code) codeReads.push({ where, options, inTransaction: em.isInTransaction() })
      return baseFindOne(entity, where)
    }) as FakeEm['findOne']

    await undo()
    expect(tables.get(Code)?.find((row) => row.id === codeId)).toBeUndefined()
    expect(codeReads).toEqual([
      {
        where: { id: codeId, tenantId: TENANT, organizationId: ORG },
        options: { lockMode: LockMode.PESSIMISTIC_WRITE },
        inTransaction: true,
      },
    ])
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
  })

  it.each([
    ['active usage row', { used: 1, revertedAt: null }],
    ['reverted usage row', { used: 0, revertedAt: new Date() }],
  ])('undo refuses with 409 when a %s exists so redemption history is preserved', async (_label, caseData) => {
    const { em, tables } = createFakeEm()
    const { codeId, dataEngine, undo } = await runLoggedCreate(em, {
      name: 'Redeemed code',
      type: 'static',
      code: 'USED10',
      usage: 'single',
      active: true,
    })
    const code = tables.get(Code)!.find((row) => row.id === codeId)!
    code.used = caseData.used
    seedCodeUsage(tables, { codeId, revertedAt: caseData.revertedAt })
    dataEngine.markOrmEntityChange.mockClear()

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoHasUsage' },
    })
    expect(tables.get(Code)?.find((row) => row.id === codeId)).toBeDefined()
    expect(tables.get(CodeUsage)?.filter((row) => row.codeId === codeId)).toHaveLength(1)
    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('undo refuses with 409 when the code usage counter is positive even without a usage row', async () => {
    const { em, tables } = createFakeEm()
    const { codeId, undo } = await runLoggedCreate(em, {
      name: 'Counter-only code',
      type: 'static',
      code: 'CNT10',
      usage: 'multiple',
      usageAmount: 5,
      active: true,
    })
    const code = tables.get(Code)!.find((row) => row.id === codeId)!
    code.used = 1

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoHasUsage' },
    })
    expect(tables.get(Code)?.find((row) => row.id === codeId)).toBeDefined()
  })

  it('undo refuses with 409 when the created code was already soft-deleted', async () => {
    const { em, tables } = createFakeEm()
    const { codeId, undo } = await runLoggedCreate(em, {
      name: 'Deleted code',
      type: 'static',
      code: 'DEL10',
      usage: 'unlimited',
      active: true,
    })
    const code = tables.get(Code)!.find((row) => row.id === codeId)!
    code.deletedAt = new Date()

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
    expect(tables.get(Code)?.find((row) => row.id === codeId)).toBeDefined()
  })

  it('undo refuses with 409 when the created code was edited or deactivated before undo', async () => {
    const { em, tables } = createFakeEm()
    const { codeId, dataEngine, undo } = await runLoggedCreate(em, {
      name: 'Edited code',
      type: 'static',
      code: 'EDIT10',
      usage: 'unlimited',
      active: true,
    })
    const code = tables.get(Code)!.find((row) => row.id === codeId)!
    code.active = false
    code.usagePerCustomer = 1
    dataEngine.markOrmEntityChange.mockClear()

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
    expect(tables.get(Code)?.find((row) => row.id === codeId)).toBeDefined()
    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('undo removes an untouched dynamic code even after vouchers were generated', async () => {
    const { em, tables } = createFakeEm()
    const { codeId, undo } = await runLoggedCreate(em, {
      name: 'Generated pool',
      type: 'dynamic',
      amount: 10,
      length: 8,
      usage: 'single',
      active: true,
    })
    const code = tables.get(Code)!.find((row) => row.id === codeId)!
    code.generated = 10

    await undo()
    expect(tables.get(Code)?.find((row) => row.id === codeId)).toBeUndefined()
  })

  it('undo refuses with 409 when the created code row is already missing', async () => {
    const { em, tables } = createFakeEm()
    const { codeId, undo } = await runLoggedCreate(em, {
      name: 'Missing code',
      type: 'static',
      code: 'MISS10',
      usage: 'unlimited',
      active: true,
    })
    tables.set(Code, (tables.get(Code) ?? []).filter((row) => row.id !== codeId))

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
  })
})

describe('promotions.code.update command', () => {
  it('updates fields and emits an updated side effect', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Old name', active: true })
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    const result = await updateCodeCommand.execute({ id: code.id, name: 'New name', active: false } as any, ctx)

    expect(result.codeId).toBe(code.id)
    expect(code.name).toBe('New name')
    expect(code.active).toBe(false)
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'updated' }))
  })

  it('answers a cross-tenant code as not-found (404), never a 403 existence oracle', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { tenantId: 'other-tenant' })
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    expect.assertions(2)
    try {
      await updateCodeCommand.execute({ id: code.id, name: 'New name' } as any, ctx)
    } catch (err) {
      expect(isCrudHttpError(err)).toBe(true)
      expect(isCrudHttpError(err) && err.status).toBe(404)
    }
  })

  it('round-trips create → update → undo back to the pre-update snapshot', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', usageAmount: null })
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    const prepared = await updateCodeCommand.prepare!({ id: code.id, name: 'Changed' } as any, ctx)
    await updateCodeCommand.execute({ id: code.id, name: 'Changed' } as any, ctx)
    expect(code.name).toBe('Changed')

    const after = await updateCodeCommand.captureAfter!({ id: code.id, name: 'Changed' } as any, { codeId: code.id }, ctx)
    const logEntry = await updateCodeCommand.buildLog!({
      input: { id: code.id, name: 'Changed' } as any,
      result: { codeId: code.id },
      ctx,
      snapshots: { before: prepared && 'before' in prepared ? prepared.before : undefined, after },
    })
    expect(logEntry).not.toBeNull()

    const undoPayload = extractUndoPayload<{ before?: { name: string } }>({ commandPayload: logEntry!.payload } as any)
    expect(undoPayload?.before?.name).toBe('Original')

    await updateCodeCommand.undo!({ logEntry: { commandPayload: logEntry!.payload } as any, ctx, input: {} as any })
    expect(code.name).toBe('Original')
  })

  type UpdateInput = Parameters<typeof updateCodeCommand.execute>[0]
  type UpdateUndoArgs = Parameters<NonNullable<typeof updateCodeCommand.undo>>[0]

  function undoUpdate(payload: unknown, ctx: CommandRuntimeContext) {
    const logEntry = { commandPayload: payload } as unknown as UpdateUndoArgs['logEntry']
    return updateCodeCommand.undo!({ logEntry, ctx, input: {} as UpdateUndoArgs['input'] })
  }

  async function runLoggedUpdate(
    em: FakeEm,
    code: Row,
    input: Omit<UpdateInput, 'id'>,
    afterCommit: () => void = () => {},
  ) {
    const ctx = fakeCtx(em, { dataEngine: fakeDataEngine() })
    const updateInput: UpdateInput = { id: code.id as string, ...input }
    const prepared = await updateCodeCommand.prepare!(updateInput, ctx)
    await updateCodeCommand.execute(updateInput, ctx)
    afterCommit()
    const after = await updateCodeCommand.captureAfter!(updateInput, { codeId: code.id as string }, ctx)
    const logEntry = await updateCodeCommand.buildLog!({
      input: updateInput,
      result: { codeId: code.id as string },
      ctx,
      snapshots: { before: prepared && 'before' in prepared ? prepared.before : undefined, after },
    })
    const undo = () => undoUpdate(logEntry!.payload, ctx)
    const redo = () => updateCodeCommand.redo
      ? updateCodeCommand.redo({ input: updateInput, ctx, logEntry: { commandPayload: logEntry!.payload } })
      : updateCodeCommand.execute(updateInput, ctx)
    return Object.assign(undo, { redo })
  }

  it('undo does not reactivate a code that was used up after the update it reverts', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', usage: 'single', used: 0, active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Changed' })

    code.used = 1
    code.active = false

    await undo()
    expect(code.name).toBe('Original')
    expect(code.active).toBe(false)
  })

  it('undo does not reactivate a code used up between the update commit and its log snapshot', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', usage: 'single', used: 0, active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Changed' }, () => {
      code.used = 1
      code.active = false
    })

    await undo()
    expect(code.name).toBe('Original')
    expect(code.used).toBe(1)
    expect(code.active).toBe(false)
  })

  it('undo reactivates a code used up after the update when the restored usage limit leaves uses again', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'multiple', usageAmount: 5, used: 0, active: true })
    const undo = await runLoggedUpdate(em, code, { usageAmount: 3 })

    code.used = 3
    code.active = false

    await undo()
    expect(code.usageAmount).toBe(5)
    expect(code.active).toBe(true)
  })

  it('undo keeps a used-up code inactive when the log entry carries no after snapshot', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', usage: 'single', used: 0, active: true })
    const ctx = fakeCtx(em, { dataEngine: fakeDataEngine() })
    const before = { ...code, updatedAt: (code.updatedAt as Date).toISOString() }
    code.name = 'Changed'
    code.used = 1
    code.active = false

    await undoUpdate({ undo: { before } }, ctx)
    expect(code.name).toBe('Original')
    expect(code.active).toBe(false)
  })

  it('undo deactivates a code redeemed after the update when the restored usage limit leaves no uses', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', used: 0, active: true })
    const undo = await runLoggedUpdate(em, code, { usage: 'unlimited' })

    code.used = 1

    await undo()
    expect(code.usage).toBe('single')
    expect(code.active).toBe(false)
  })

  it('undo refuses with 409 when a dynamic code was deactivated after the update', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, name: 'Original', usage: 'single', used: 1, active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Changed' })

    code.active = false

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
    expect(code.name).toBe('Changed')
    expect(code.active).toBe(false)
  })

  it('undo still restores the active flag of a dynamic code when the log entry carries no after snapshot', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, name: 'Original', usage: 'single', used: 1, active: true })
    const ctx = fakeCtx(em, { dataEngine: fakeDataEngine() })
    const before = { ...code, updatedAt: (code.updatedAt as Date).toISOString() }
    code.name = 'Changed'
    code.active = false

    await undoUpdate({ undo: { before } }, ctx)
    expect(code.name).toBe('Original')
    expect(code.active).toBe(true)
  })

  it('undo refuses with 409 when another admin deactivated the code and set a per-customer limit after a rename', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, {
      name: 'Original',
      usage: 'unlimited',
      usagePerCustomer: null,
      used: 0,
      active: true,
    })
    const undo = await runLoggedUpdate(em, code, { name: 'Renamed' })

    code.active = false
    code.usagePerCustomer = 1

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
    expect(code.name).toBe('Renamed')
    expect(code.active).toBe(false)
    expect(code.usagePerCustomer).toBe(1)
  })

  it('undo refuses with 409 when a static code with remaining uses was deactivated afterwards', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', usage: 'multiple', usageAmount: 5, used: 0, active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Renamed' })

    code.used = 1
    code.active = false

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
    expect(code.active).toBe(false)
  })

  it('undo refuses with 409 when only usagePerCustomer changed afterwards', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', usage: 'unlimited', usagePerCustomer: null, active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Renamed' })

    code.usagePerCustomer = 2

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
    expect(code.usagePerCustomer).toBe(2)
  })

  it('undo refuses with 409 when an inactive code became active afterwards', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', usage: 'multiple', usageAmount: 2, used: 2, active: false })
    const undo = await runLoggedUpdate(em, code, { name: 'Renamed' })

    code.used = 1
    code.active = true

    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
    expect(code.active).toBe(true)
    expect(code.name).toBe('Renamed')
  })

  it('undo refuses with 409 when the code was deleted or removed after the update', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { name: 'Original', active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Renamed' })

    code.deletedAt = new Date()
    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })

    tables.set(Code, [])
    await expect(undo()).rejects.toMatchObject({
      status: 409,
      body: { code: 'promotions.codes.errors.undoStale' },
    })
  })

  it('undo of a deactivation still reactivates a used-up code', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', used: 1, active: true })
    const undo = await runLoggedUpdate(em, code, { active: false })
    expect(code.active).toBe(false)

    await undo()
    expect(code.active).toBe(true)
  })

  it('undo of a deactivation keeps a code inactive when it was reactivated and used up before the undo', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', used: 0, active: true })
    const undoDeactivation = await runLoggedUpdate(em, code, { active: false })
    const undoReactivation = await runLoggedUpdate(em, code, { active: true })

    code.used = 1
    code.active = false

    await undoReactivation()
    expect(code.active).toBe(false)
    await undoDeactivation()
    expect(code.active).toBe(false)
  })

  it.each([
    { usage: 'single', usageAmount: null, used: 1 },
    { usage: 'multiple', usageAmount: 3, used: 3 },
  ] as const)('redo keeps an exhausted $usage code inactive after a full-form rename', async (limits) => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { ...limits, used: 0, name: 'Original', active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Changed', active: true })
    code.used = limits.used
    code.active = false

    await undo()
    await undo.redo()

    expect(code.name).toBe('Changed')
    expect(code.used).toBe(limits.used)
    expect(code.active).toBe(false)
  })

  it('redo keeps a code inactive when it was redeemed after an activation edit', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', used: 0, active: false })
    const undo = await runLoggedUpdate(em, code, { active: true })
    code.used = 1
    code.active = false

    await undo()
    await undo.redo()

    expect(code.active).toBe(false)
  })

  it('redo applies the replayed usage limit before checking whether uses remain', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'multiple', usageAmount: 5, used: 0 })
    const undo = await runLoggedUpdate(em, code, { usageAmount: 3, active: true })
    code.used = 3
    code.active = false

    await undo()
    expect(code.active).toBe(true)
    await undo.redo()

    expect(code.usageAmount).toBe(3)
    expect(code.active).toBe(false)
  })

  it('redo reads committed redemption state under a scoped row lock before applying the update', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', used: 0, active: true })
    const undo = await runLoggedUpdate(em, code, { name: 'Changed', active: true })
    await undo()
    const baseFindOne = em.findOne
    const lockedReads: Array<{ where: Row; options: unknown; inTransaction: boolean }> = []
    em.findOne = (async (entity: Function, where: Row, options?: { lockMode?: LockMode }) => {
      if (entity === Code && options?.lockMode === LockMode.PESSIMISTIC_WRITE) {
        lockedReads.push({ where, options, inTransaction: em.isInTransaction() })
        code.used = 1
        code.active = false
      }
      return baseFindOne(entity, where)
    }) as FakeEm['findOne']

    await undo.redo()

    expect(code.name).toBe('Changed')
    expect(code.active).toBe(false)
    expect(lockedReads).toEqual([{
      where: { id: code.id, tenantId: TENANT, organizationId: ORG, deletedAt: null },
      options: { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      inTransaction: true,
    }])
  })

  it('redo preserves deliberate activation when no redemption occurred since the edit', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', used: 1, active: false })
    const undo = await runLoggedUpdate(em, code, { active: true })

    await undo()
    await undo.redo()

    expect(code.active).toBe(true)
  })

  it('redo preserves dynamic-code activation independently of generated-code usage', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'dynamic', code: null, usage: 'single', used: 0 })
    const undo = await runLoggedUpdate(em, code, { name: 'Changed', active: true })

    await undo()
    code.used = 1
    code.active = false
    await undo.redo()

    expect(code.active).toBe(true)
  })

  it('undo reads the code under a scoped row lock inside its transaction', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', used: 0, active: true })
    const undo = await runLoggedUpdate(em, code, { usage: 'unlimited' })
    const baseFindOne = em.findOne
    const codeReads: Array<{ where: Row; options: unknown; inTransaction: boolean }> = []
    em.findOne = (async (entity: Function, where: Row, options?: unknown) => {
      if (entity === Code) codeReads.push({ where, options, inTransaction: em.isInTransaction() })
      return baseFindOne(entity, where)
    }) as FakeEm['findOne']

    await undo()
    expect(codeReads).toEqual([
      {
        where: { id: code.id, tenantId: TENANT, organizationId: ORG },
        options: { lockMode: LockMode.PESSIMISTIC_WRITE },
        inTransaction: true,
      },
    ])
  })
})

describe('promotions.code.update merged-record validation (#7633 item 9)', () => {
  async function expectRejected(run: () => Promise<unknown>, path: string, message: string) {
    const error = await run().then(() => null, (err: unknown) => err)
    expect(error).toBeInstanceOf(ZodError)
    expect((error as ZodError).issues).toEqual([
      expect.objectContaining({ code: 'custom', path: [path], message }),
    ])
  }

  it('rejects switching usage to "multiple" while the stored usageAmount is null', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'single', usageAmount: null })
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    await expectRejected(
      () => updateCodeCommand.execute({ id: code.id, usage: 'multiple' } as any, ctx),
      'usageAmount',
      'usageAmount is required when usage is "multiple"',
    )
    expect(code.usage).toBe('single')
    expect(dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('rejects clearing the code string of a stored static code', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'static', code: 'QAWIN1' })
    const ctx = fakeCtx(em, { dataEngine: fakeDataEngine() })

    await expectRejected(
      () => updateCodeCommand.execute({ id: code.id, code: null } as any, ctx),
      'code',
      'code is required for a static code',
    )
    expect(code.code).toBe('QAWIN1')
  })

  it('rejects clearing usageAmount of a stored "multiple" code', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'multiple', usageAmount: 5 })
    const ctx = fakeCtx(em, { dataEngine: fakeDataEngine() })

    await expectRejected(
      () => updateCodeCommand.execute({ id: code.id, usageAmount: null } as any, ctx),
      'usageAmount',
      'usageAmount is required when usage is "multiple"',
    )
    expect(code.usageAmount).toBe(5)
  })

  it('accepts valid partial updates that satisfy the merged shape', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { usage: 'multiple', usageAmount: 5 })
    const ctx = fakeCtx(em, { dataEngine: fakeDataEngine() })

    await updateCodeCommand.execute({ id: code.id, usageAmount: 3 } as any, ctx)
    await updateCodeCommand.execute({ id: code.id, code: 'NEWCODE' } as any, ctx)
    await updateCodeCommand.execute({ id: code.id, usage: 'unlimited', usageAmount: null } as any, ctx)

    expect(code.usageAmount).toBeNull()
    expect(code.usage).toBe('unlimited')
    expect(code.code).toBe('NEWCODE')
  })

  it('keeps the active toggle working on a code whose stored shape is already inconsistent', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { type: 'static', code: null, usage: 'multiple', usageAmount: null, active: true })
    const ctx = fakeCtx(em, { dataEngine: fakeDataEngine() })

    await updateCodeCommand.execute({ id: code.id, active: false } as any, ctx)

    expect(code.active).toBe(false)
  })
})

describe('promotions.code.delete command', () => {
  it('soft-deletes the code and deactivates only its own active generated codes', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables)
    const otherCode = seedCode(tables)
    const ownActive = seedGeneratedCode(tables, { codeId: code.id, active: true })
    const ownAlreadyInactive = seedGeneratedCode(tables, { codeId: code.id, active: false })
    const otherActive = seedGeneratedCode(tables, { codeId: otherCode.id, active: true })
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    await deleteCodeCommand.execute({ id: code.id } as any, ctx)

    expect(code.deletedAt).not.toBeNull()
    expect(ownActive.active).toBe(false)
    expect(ownAlreadyInactive.active).toBe(false)
    // A DIFFERENT code's generated row must never be touched by this delete.
    expect(otherActive.active).toBe(true)
    expect(dataEngine.markOrmEntityChange).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
  })

  it('undo restores the Code row AND re-activates exactly the rows this delete deactivated, never ones already inactive for another reason', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables)
    const wasActive = seedGeneratedCode(tables, { codeId: code.id, active: true })
    const wasAlreadyInactive = seedGeneratedCode(tables, { codeId: code.id, active: false })
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    const prepared = await deleteCodeCommand.prepare!({ id: code.id } as any, ctx)
    await deleteCodeCommand.execute({ id: code.id } as any, ctx)
    expect(wasActive.active).toBe(false)

    const logEntry = await deleteCodeCommand.buildLog!({
      input: { id: code.id } as any,
      result: { codeId: code.id },
      ctx,
      snapshots: { before: prepared && 'before' in prepared ? prepared.before : undefined },
    })
    expect(logEntry).not.toBeNull()

    await deleteCodeCommand.undo!({ logEntry: { commandPayload: logEntry!.payload } as any, ctx, input: {} as any })

    expect(code.deletedAt).toBeNull()
    expect(wasActive.active).toBe(true)
    // This row was already inactive BEFORE the delete (e.g. spent by `codes/use`) — undo
    // must not resurrect it just because it happens to belong to the same code.
    expect(wasAlreadyInactive.active).toBe(false)
  })

  it('answers a cross-tenant code with the exact same 404 envelope as an unknown code on delete and update', async () => {
    const { em, tables } = createFakeEm()
    const code = seedCode(tables, { tenantId: 'other-tenant' })
    const unknownId = randomUUID()
    const dataEngine = fakeDataEngine()
    const ctx = fakeCtx(em, { dataEngine })

    const captureError = async (fn: () => Promise<unknown>) => {
      try {
        await fn()
        return null
      } catch (err) {
        return err
      }
    }

    const foreignDeleteErr = await captureError(() => deleteCodeCommand.execute({ id: code.id } as any, ctx))
    const unknownDeleteErr = await captureError(() => deleteCodeCommand.execute({ id: unknownId } as any, ctx))
    expect(isCrudHttpError(foreignDeleteErr)).toBe(true)
    expect(isCrudHttpError(unknownDeleteErr)).toBe(true)
    expect(isCrudHttpError(foreignDeleteErr) && foreignDeleteErr.status).toBe(404)
    expect(isCrudHttpError(unknownDeleteErr) && unknownDeleteErr.status).toBe(404)
    expect(isCrudHttpError(foreignDeleteErr) && foreignDeleteErr.body).toEqual(
      isCrudHttpError(unknownDeleteErr) && unknownDeleteErr.body,
    )

    const foreignUpdateErr = await captureError(() =>
      updateCodeCommand.execute({ id: code.id, name: 'Updated' } as any, ctx),
    )
    const unknownUpdateErr = await captureError(() =>
      updateCodeCommand.execute({ id: unknownId, name: 'Updated' } as any, ctx),
    )
    expect(isCrudHttpError(foreignUpdateErr)).toBe(true)
    expect(isCrudHttpError(unknownUpdateErr)).toBe(true)
    expect(isCrudHttpError(foreignUpdateErr) && foreignUpdateErr.status).toBe(404)
    expect(isCrudHttpError(unknownUpdateErr) && unknownUpdateErr.status).toBe(404)
    expect(isCrudHttpError(foreignUpdateErr) && foreignUpdateErr.body).toEqual(
      isCrudHttpError(unknownUpdateErr) && unknownUpdateErr.body,
    )
  })
})
