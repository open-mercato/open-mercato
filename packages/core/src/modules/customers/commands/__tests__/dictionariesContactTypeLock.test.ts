import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { CommandHandler, CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { acquireAdvisoryXactLock } from '@open-mercato/shared/lib/db/advisoryLock'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerDictionaryEntry } from '../../data/entities'
import { COMPANY_CONTACT_TYPE_DICTIONARY_KIND, PERSON_CONTACT_TYPE_DICTIONARY_KIND } from '../../lib/contactPoints/constants'

type Input = { tenantId: string; organizationId: string; kind: string; value?: string; label?: string; id?: string }
type Result = { entryId: string; mode?: string }
const commands = new Map<string, CommandHandler<Input, Result>>()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (handler: CommandHandler<Input, Result>) => commands.set(handler.id, handler),
}))
jest.mock('@open-mercato/shared/lib/db/advisoryLock', () => {
  const actual = jest.requireActual<typeof import('@open-mercato/shared/lib/db/advisoryLock')>('@open-mercato/shared/lib/db/advisoryLock')
  return { ...actual, acquireAdvisoryXactLock: jest.fn(actual.acquireAdvisoryXactLock) }
})
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(), findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => `pl.${key}` }),
}))

import '../dictionaries'

const tenantId = randomUUID()
const organizationId = randomUUID()
const ancestorId = randomUUID()
const siblingId = randomUUID()
const base = { tenantId, organizationId, kind: PERSON_CONTACT_TYPE_DICTIONARY_KIND }
const create = commands.get('customers.dictionaryEntries.create')!
const update = commands.get('customers.dictionaryEntries.update')!
const remove = commands.get('customers.dictionaryEntries.delete')!

function row(value: string, org = organizationId, kind: string = base.kind) {
  return Object.assign(new CustomerDictionaryEntry(), {
    id: randomUUID(), tenantId, organizationId: org, kind, value, normalizedValue: value.toLowerCase(), label: value,
  })
}

type Filter = { tenantId?: string; organizationId?: string | { $in: string[] }; kind?: string; normalizedValue?: string; id?: string }
function setup(...initial: CustomerDictionaryEntry[]) {
  const rows = new Map(initial.map((entry) => [entry.id, entry]))
  const trace: string[] = []
  let previousLock = Promise.resolve()
  const fork = () => {
    let inTransaction = false
    let releaseLock: (() => void) | undefined
    let backup: Map<string, CustomerDictionaryEntry> | undefined
    return {
      isInTransaction: () => inTransaction,
      begin: async () => { trace.push('begin'); inTransaction = true },
      execute: async (sql: string, params: [string] | [string, string[], string, string, string]) => {
        expect(inTransaction).toBe(true)
        if (params.length === 5) {
          expect(releaseLock).toBeDefined()
          expect(sql).toMatch(/^\s*select id\s+from customer_dictionary_entries/)
          expect(sql).toMatch(/\blimit 1\s*$/)
          const [queryTenantId, organizations, kind] = params
          expect(organizations).toEqual([organizationId, ancestorId])
          const match = Array.from(rows.values()).find((entry) =>
            entry.tenantId === queryTenantId && organizations.includes(entry.organizationId) && entry.kind === kind
            && (entry.normalizedValue.trim() || entry.value.trim()),
          )
          return match ? [{ id: match.id }] : []
        }
        expect(params).toEqual([`customers:contact-point-types:${tenantId}`])
        const waitingFor = previousLock
        previousLock = new Promise((resolve) => { releaseLock = resolve })
        trace.push('waiting')
        await waitingFor
        trace.push('locked')
        backup = new Map(Array.from(rows, ([id, entry]) => [id, Object.assign(new CustomerDictionaryEntry(), entry)]))
      },
      commit: async () => { trace.push('commit'); inTransaction = false; releaseLock?.() },
      rollback: async () => {
        trace.push('rollback')
        inTransaction = false
        if (backup) {
          rows.clear()
          for (const [id, entry] of backup) rows.set(id, entry)
        }
        releaseLock?.()
      },
      create: (_entity: typeof CustomerDictionaryEntry, fields: Partial<CustomerDictionaryEntry>) =>
        Object.assign(new CustomerDictionaryEntry(), { id: randomUUID() }, fields),
      persist: (entries: CustomerDictionaryEntry | CustomerDictionaryEntry[]) => {
        for (const entry of [entries].flat()) rows.set(entry.id, entry)
      },
      remove: (entries: CustomerDictionaryEntry | CustomerDictionaryEntry[]) => {
        for (const entry of [entries].flat()) rows.delete(entry.id)
      },
      flush: async () => undefined,
    }
  }
  function matches(filter: Filter) {
    return Array.from(rows.values()).filter((entry) => {
      const org = filter.organizationId
      return (!filter.id || filter.id === entry.id)
        && (!filter.tenantId || filter.tenantId === entry.tenantId)
        && (!filter.kind || filter.kind === entry.kind)
        && (!filter.normalizedValue || filter.normalizedValue === entry.normalizedValue)
        && (!org || (typeof org === 'string' ? entry.organizationId === org : org.$in.includes(entry.organizationId)))
    })
  }
  const findOne = findOneWithDecryption as jest.Mock
  const find = findWithDecryption as jest.Mock
  findOne.mockImplementation(async (_em, entity, filter: Filter) => entity === Organization
    ? { id: organizationId }
    : matches(filter)[0] ?? null)
  find.mockImplementation(async (_em, _entity, filter: Filter, options?: { limit?: number }) =>
    matches(filter).slice(0, options?.limit),
  )
  const invalidate = jest.fn(async () => { trace.push('invalidate') })
  const container = createContainer().register({
    em: asValue({ fork }),
    cache: asValue({ deleteByTags: invalidate }),
    organizationHierarchyService: asValue({ resolveAncestorIds: async () => { trace.push('chain'); return [ancestorId] } }),
  })
  const ctx: CommandRuntimeContext = {
    container, auth: null, systemActor: true, organizationScope: null, selectedOrganizationId: organizationId, organizationIds: [organizationId],
  }
  return { ctx, rows, trace, invalidate, fork }
}

type Snapshot = { id: string; value: string; label: string; updatedAt: string }
async function createLog(input: Input, result: Result, ctx: CommandRuntimeContext) {
  const after = await create.captureAfter!(input, result, ctx)
  const log = await create.buildLog!({ input, result, ctx, snapshots: { after } })
  const logEntry: CommandUndoLogEntry = { commandPayload: log!.payload, snapshotAfter: log!.snapshotAfter }
  const { undo } = log!.payload as { undo: { after: Snapshot; materializedDefaults: Snapshot[] } }
  return { logEntry, undo }
}

describe('contact-type dictionary transactions', () => {
  beforeEach(() => jest.clearAllMocks())
  afterEach(() => jest.useRealTimers())

  it.each([
    [PERSON_CONTACT_TYPE_DICTIONARY_KIND, ['work', 'mobile', 'private']],
    [COMPANY_CONTACT_TYPE_DICTIONARY_KIND, ['general', 'billing', 'switchboard']],
  ] as const)('materializes the %s defaults at the target, with translated labels', async (kind, defaults) => {
    const siblingEntry = row('sibling', siblingId, kind)
    const { ctx, rows, trace, invalidate } = setup(siblingEntry)
    const input = { ...base, kind, value: 'after-hours' }
    const result = await create.execute(input, ctx)
    const { undo } = await createLog(input, result, ctx)
    expect(result.mode).toBe('created')
    expect(undo.after.id).toBe(result.entryId)
    expect(undo.materializedDefaults.map((entry) => entry.value)).toEqual(defaults)
    for (const snapshot of [undo.after, ...undo.materializedDefaults]) {
      expect(snapshot).toMatchObject({ tenantId, organizationId, kind, updatedAt: expect.any(String) })
      expect(rows.get(snapshot.id)?.organizationId).toBe(organizationId)
    }
    for (const snapshot of undo.materializedDefaults) {
      expect(snapshot.label).toBe(`pl.customers.contactPoints.defaultTypes.${snapshot.value}`)
    }
    expect(rows.size).toBe(defaults.length + 2)
    expect(rows.get(siblingEntry.id)).toBe(siblingEntry)
    expect(trace).toEqual(['begin', 'waiting', 'locked', 'chain', 'commit', 'invalidate'])
    expect(invalidate).toHaveBeenCalledWith([`customers:dictionaries:${tenantId}:${kind}:org:${organizationId}`])
  })

  it('uses the translated label for a requested default without a label override', async () => {
    const { ctx, rows } = setup()
    const result = await create.execute({ ...base, value: 'mobile' }, ctx)
    expect(result.mode).toBe('created')
    expect(rows.get(result.entryId)?.label).toBe('pl.customers.contactPoints.defaultTypes.mobile')
  })

  it('creates a requested default once and retains ordinary POST upserts', async () => {
    const { ctx, rows } = setup()
    const input = { ...base, value: 'Work', label: 'Office' }
    const first = await create.execute(input, ctx)
    expect(first.mode).toBe('created')
    expect(rows.get(first.entryId)).toMatchObject({ value: 'work', label: 'Office' })
    expect(rows.size).toBe(3)
    const { undo } = await createLog(input, first, ctx)
    expect(undo.materializedDefaults.map(({ value }) => value)).toEqual(['mobile', 'private'])
    await expect(create.execute({ ...input, label: 'Updated' }, ctx)).resolves.toMatchObject({ mode: 'updated', entryId: first.entryId })
    await expect(create.execute({ ...input, label: 'Updated' }, ctx)).resolves.toMatchObject({ mode: 'unchanged', entryId: first.entryId })
  })

  it.each([ancestorId, organizationId])('leaves a populated chain intact when an entry exists at %s', async (org) => {
    const existing = row('existing', org)
    existing.normalizedValue = '\t\u00a0'
    const { ctx, rows } = setup(existing)
    const input = { ...base, value: 'work' }
    const result = await create.execute(input, ctx)
    expect(rows.size).toBe(2)
    expect((await createLog(input, result, ctx)).undo.materializedDefaults).toEqual([])
  })

  it('checks a large populated chain without hydrating entries', async () => {
    const entries = Array.from({ length: 1_000 }, (_, index) => row(`existing-${index}`, index % 2 ? ancestorId : organizationId))
    const { ctx, rows } = setup(...entries)
    const input = { ...base, value: 'after-hours' }
    const result = await create.execute(input, ctx)
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(rows.size).toBe(entries.length + 1)
    expect((await createLog(input, result, ctx)).undo.materializedDefaults).toEqual([])
  })

  it('materializes defaults when the chain contains only blank keys and a sibling has a nonblank key', async () => {
    const { ctx, rows } = setup(row('\t\u00a0'), row('   ', ancestorId), row('sibling', siblingId))
    const input = { ...base, value: 'after-hours' }
    const result = await create.execute(input, ctx)
    expect(rows.size).toBe(7)
    expect((await createLog(input, result, ctx)).undo.materializedDefaults.map(({ value }) => value)).toEqual([
      'work', 'mobile', 'private',
    ])
  })

  it('serializes competing first creates before the chain read', async () => {
    const { ctx, rows, trace } = setup()
    const inputs = ['after-hours', 'weekend'].map((value) => ({ ...base, value }))
    const results = await Promise.all(inputs.map((input) => create.execute(input, ctx)))
    const logs = await Promise.all(results.map((result, index) => createLog(inputs[index], result, ctx)))
    expect(logs.map(({ undo }) => undo.materializedDefaults.length).sort()).toEqual([0, 3])
    expect(Array.from(rows.values(), (entry) => entry.value).sort()).toEqual(['after-hours', 'mobile', 'private', 'weekend', 'work'])
    expect(trace.filter((event) => ['locked', 'chain', 'commit'].includes(event))).toEqual([
      'locked', 'chain', 'commit', 'locked', 'chain', 'commit',
    ])
  })

  it('undoes all first-create rows and redoes them with their original IDs and logged labels', async () => {
    const { ctx, rows } = setup()
    const input = { ...base, value: 'after-hours' }
    jest.useFakeTimers({ now: Date.parse('2026-12-01T10:00:00Z') })
    const original = await createLog(input, await create.execute(input, ctx), ctx)
    jest.setSystemTime(new Date('2026-12-01T10:01:00Z'))
    const logged = [original.undo.after, ...original.undo.materializedDefaults]
    await create.undo!({ input, ctx, logEntry: original.logEntry })
    expect(rows.size).toBe(0)
    const redone = await create.redo!({ input, ctx, logEntry: original.logEntry })
    expect(rows.size).toBe(logged.length)
    for (const entry of logged) expect(rows.get(entry.id)).toMatchObject({ value: entry.value, label: entry.label })
    const redoLog = await createLog(input, redone, ctx)
    expect(redoLog.undo.after.updatedAt).not.toBe(original.undo.after.updatedAt)
    expect(redoLog.undo.materializedDefaults[0].updatedAt).not.toBe(original.undo.materializedDefaults[0].updatedAt)
    await expect(create.undo!({ input, ctx, logEntry: original.logEntry })).rejects.toMatchObject({ status: 409 })
    await create.undo!({ input, ctx, logEntry: redoLog.logEntry })
    expect(rows.size).toBe(0)
  })

  it.each(['label', 'updatedAt', 'missing', 'extra', 'blank', 'shadowed ancestor'])('rejects first-create undo after %s drift without removing rows', async (drift) => {
    const { ctx, rows, trace } = setup()
    const input = { ...base, value: 'weekend' }
    const result = await create.execute(input, ctx)
    const { logEntry, undo } = await createLog(input, result, ctx)
    const stored = rows.get(undo.materializedDefaults[0].id)!
    switch (drift) {
      case 'label': stored.label = 'Changed'; break
      case 'updatedAt': stored.updatedAt = new Date(stored.updatedAt.getTime() + 1); break
      case 'missing': rows.delete(stored.id); break
      case 'blank': {
        const blank = row('\t\u00a0', ancestorId)
        rows.set(blank.id, blank)
        break
      }
      default: {
        const extra = drift === 'extra' ? row('extra') : row(stored.value, ancestorId)
        rows.set(extra.id, extra)
      }
    }
    const before = Array.from(rows.values()).map((entry) => ({ ...entry }))
    await expect(create.undo!({ input, ctx, logEntry })).rejects.toMatchObject({ status: 409 })
    expect(Array.from(rows.values())).toEqual(before)
    expect(trace.at(-1)).toBe('rollback')
  })

  it('requires an empty chain for first-create redo', async () => {
    const { ctx, rows } = setup()
    const input = { ...base, value: 'work' }
    const { logEntry } = await createLog(input, await create.execute(input, ctx), ctx)
    await create.undo!({ input, ctx, logEntry })
    const extra = row('replacement', ancestorId)
    rows.set(extra.id, extra)
    await expect(create.redo!({ input, ctx, logEntry })).rejects.toMatchObject({ status: 409 })
    expect(Array.from(rows.keys())).toEqual([extra.id])
  })

  it.each(['undo', 'redo'] as const)('rejects %s of a first create with bounded reads on a large populated chain', async (replay) => {
    const { ctx, rows, invalidate } = setup()
    const input = { ...base, value: 'weekend' }
    const { logEntry, undo } = await createLog(input, await create.execute(input, ctx), ctx)
    if (replay === 'redo') await create.undo!({ input, ctx, logEntry })
    jest.clearAllMocks()
    for (let index = 0; index < 1_000; index++) {
      const additional = row(`additional-${index}`, index % 2 ? organizationId : ancestorId)
      rows.set(additional.id, additional)
    }
    const before = Array.from(rows.values(), (entry) => ({ ...entry }))

    await expect(create[replay]!({ input, ctx, logEntry })).rejects.toMatchObject({ status: 409 })

    if (replay === 'undo') {
      const limit = 2 + undo.materializedDefaults.length
      expect(findWithDecryption).toHaveBeenCalledTimes(1)
      expect(findWithDecryption).toHaveBeenCalledWith(expect.anything(), CustomerDictionaryEntry, {
        tenantId, kind: base.kind, organizationId: { $in: [organizationId, ancestorId] },
      }, { refresh: true, limit }, { tenantId, organizationId })
      expect(await jest.mocked(findWithDecryption).mock.results[0].value).toHaveLength(limit)
    } else {
      expect(findWithDecryption).not.toHaveBeenCalled()
    }
    expect(Array.from(rows.values())).toEqual(before)
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('replays a first create when the ancestor keys are blank and a sibling has a usable key', async () => {
    const { ctx, rows } = setup()
    const input = { ...base, value: 'weekend' }
    const { logEntry, undo } = await createLog(input, await create.execute(input, ctx), ctx)
    await create.undo!({ input, ctx, logEntry })
    const blank = row('\t\u00a0', ancestorId)
    const sibling = row('sibling', siblingId)
    rows.set(blank.id, blank)
    rows.set(sibling.id, sibling)

    await expect(create.redo!({ input, ctx, logEntry })).resolves.toMatchObject({ entryId: undo.after.id })
    expect(Array.from(rows.keys())).toEqual([blank.id, sibling.id, undo.after.id, ...undo.materializedDefaults.map(({ id }) => id)])
  })

  it('replays an ordinary addition to an existing chain with or without the logged defaults field', async () => {
    const inherited = row('inherited', ancestorId)
    const { ctx, rows } = setup(inherited)
    const input = { ...base, value: 'direct' }
    const { logEntry, undo } = await createLog(input, await create.execute(input, ctx), ctx)
    expect(undo.materializedDefaults).toEqual([])
    await create.undo!({ input, ctx, logEntry })
    expect(Array.from(rows.keys())).toEqual([inherited.id])
    await expect(create.redo!({ input, ctx, logEntry })).resolves.toMatchObject({ entryId: undo.after.id })
    expect(rows.get(undo.after.id)?.value).toBe('direct')
    rows.delete(undo.after.id)
    const historicalLog = { commandPayload: { undo: { after: undo.after } } }
    await expect(create.redo!({ input, ctx, logEntry: historicalLog })).resolves.toMatchObject({ entryId: undo.after.id })
    expect(rows.get(inherited.id)?.value).toBe('inherited')
    expect(rows.get(undo.after.id)?.value).toBe('direct')
  })

  it('requires dictionary management in the target organization before a user locks or materializes contact types', async () => {
    const { ctx, rows, trace } = setup()
    const allowed = jest.fn(async () => false)
    ctx.container.register({ rbacService: asValue({ userHasAllFeaturesWithEntityManager: allowed }) })
    const editor: CommandRuntimeContext = {
      ...ctx, systemActor: undefined,
      auth: { sub: 'editor', tenantId, orgId: organizationId } as CommandRuntimeContext['auth'],
    }
    await expect(create.execute({ ...base, value: 'work' }, editor)).rejects.toMatchObject({ status: 403 })
    expect(rows.size).toBe(0)
    expect(trace).not.toContain('locked')
    expect(allowed).toHaveBeenCalledWith(expect.anything(), 'editor', ['customers.settings.manage'], { tenantId, organizationId })
    allowed.mockResolvedValue(true)
    await expect(create.execute({ ...base, value: 'work' }, editor)).resolves.toMatchObject({ mode: 'created' })
    expect(rows.size).toBeGreaterThan(0)
  })

  it.each([PERSON_CONTACT_TYPE_DICTIONARY_KIND, 'job_title'])('preserves mutation semantics and scopes locking for %s', async (kind) => {
    const existing = row('old', organizationId, kind)
    const { ctx, rows, trace } = setup(existing)
    const target = { ...base, kind, id: existing.id }
    await create.execute({ ...base, kind, value: 'new' }, ctx)
    await update.execute({ ...target, label: 'Changed' }, ctx)
    expect(rows.get(existing.id)?.label).toBe('Changed')
    await remove.execute(target, ctx)
    expect(rows.has(existing.id)).toBe(false)
    expect(trace.filter((event) => ['begin', 'locked', 'commit', 'invalidate'].includes(event))).toEqual(
      kind === 'job_title' ? Array(3).fill('invalidate') : Array(3).fill(['begin', 'locked', 'commit', 'invalidate']).flat(),
    )
  })

  it.each(['commit', 'rollback'])('joins an ambient transaction and respects its %s cache boundary', async (outcome) => {
    const { ctx, fork, invalidate, trace, rows } = setup()
    const em = fork() as unknown as EntityManager
    const input = { ...base, value: 'home' }
    const beforeTransactionalWrite = jest.fn()
    const transaction = withAtomicFlush(em, [async () => {
      await create.execute(input, { ...ctx, transactionalEm: em, beforeTransactionalWrite })
      expect(acquireAdvisoryXactLock).toHaveBeenCalledWith(em, `customers:contact-point-types:${tenantId}`)
      expect(invalidate).not.toHaveBeenCalled()
      expect(beforeTransactionalWrite).toHaveBeenCalledWith(em, input)
      if (outcome === 'rollback') throw new Error('test rollback')
    }], { transaction: true })
    if (outcome === 'rollback') {
      await expect(transaction).rejects.toThrow('test rollback')
      expect(invalidate).not.toHaveBeenCalled()
      expect(rows.size).toBe(0)
    } else {
      await transaction
      expect(trace.slice(-2)).toEqual(['commit', 'invalidate'])
    }
    expect(trace.filter((event) => event === 'begin')).toHaveLength(1)
  })
})
