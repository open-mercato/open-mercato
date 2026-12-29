import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createEventBus } from '@open-mercato/events/bus'
import { DefaultDataEngine } from '@open-mercato/shared/lib/data/engine'
import { transactionCommitSubscriber } from '@open-mercato/shared/lib/db/afterCommit'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { evaluateCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands/types'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createMockCache, createMockEntityManager } from '../../api/__tests__/test-helpers'
import { BusinessRule, RuleSet, RuleSetMember } from '../../data/entities'
import { eventsConfig } from '../../events'
import '../rules'
import '../sets'
import '../members'

// Keep the real event bus and inline consumers, isolate the local disk queue.
const mockEnqueue = jest.fn(async (_job: unknown) => {})
jest.mock('@open-mercato/queue', () => ({
  createQueue: () => ({ enqueue: mockEnqueue }),
}))

const tenantId = '123e4567-e89b-12d3-a456-426614174001'
const organizationId = '123e4567-e89b-12d3-a456-426614174002'
const id = '123e4567-e89b-12d3-a456-426614174003'
const ruleSetId = '123e4567-e89b-12d3-a456-426614174004'
const memberId = '123e4567-e89b-12d3-a456-426614174005'
const scope = { tenantId, organizationId }

function fixture() {
  const em = createMockEntityManager()
  const cache = createMockCache()
  const mark = jest.fn()
  const userHasAllFeatures = jest.fn(async () => true)
  const container = createContainer().register({
    em: asValue(em), cache: asValue(cache),
    dataEngine: asValue({ markOrmEntityChange: mark }),
    rbacService: asValue({ userHasAllFeatures }),
  })
  const ctx: CommandRuntimeContext = {
    container, auth: { sub: 'actor', tenantId, orgId: organizationId },
    organizationScope: null, organizationIds: [organizationId], selectedOrganizationId: organizationId,
  }
  em.assign.mockImplementation((row, patch) => Object.assign(row, patch))
  em.create.mockImplementation((entity, fields) => Object.assign(new entity(), fields))

  async function execute(commandId: string, input: Record<string, unknown>) {
    const handler = commandRegistry.get(commandId)!
    const result = await handler.execute(input, ctx)
    const log = await handler.buildLog!({ ctx, input, result, snapshots: {} })
    expect(log).toMatchObject({ ...scope, resourceKind: commandId.slice(0, commandId.lastIndexOf('.')) })
    const logEntry: CommandUndoLogEntry = {
      ...scope, resourceId: log!.resourceId, commandId,
      commandPayload: JSON.parse(JSON.stringify(log!.payload)),
    }
    const replay = { ctx, input: log!.redoInput ?? input, logEntry }
    return {
      undo: async () => {
        await handler.authorizeReplay!({ ...replay, operation: 'undo' })
        await handler.undo!(replay)
      },
      redo: () => handler.redo!(replay),
      result,
    }
  }

  return { em, cache, mark, userHasAllFeatures, execute, ctx }
}

test.each(['rule', 'rule_set', 'rule_set_member'])('subscribers receive scoped %s events only on commit, including undo', async (entity) => {
  const { em, ctx, execute } = fixture()
  const rule = Object.assign(new BusinessRule(), { ...scope, id })
  const ruleSet = Object.assign(new RuleSet(), { ...scope, id: ruleSetId })
  const member = Object.assign(new RuleSetMember(), { ...scope, id: memberId, rule, ruleSet })
  const row = { rule, rule_set: ruleSet, rule_set_member: member }[entity]!
  const removal = entity === 'rule_set_member'
  const command = `business_rules.${entity}.${removal ? 'remove' : 'delete'}`
  const input = removal ? { memberId, ruleSetId } : { id: row.id }
  em.findOne.mockResolvedValue(row)

  let transaction = {}
  const manager = Object.assign(em, {
    getContext: () => manager,
    getTransactionContext: () => transaction,
    getEventManager: () => ({ getSubscribers: () => new Set([transactionCommitSubscriber]) }),
  }) as unknown as EntityManager
  ctx.transactionalEm = manager
  const bus = createEventBus({ resolve: ctx.container.resolve.bind(ctx.container), queueStrategy: 'local' })
  const engine = new DefaultDataEngine(manager, ctx.container)
  ctx.container.register({ dataEngine: asValue(engine), eventBus: asValue(bus) })
  const received: unknown[] = []
  mockEnqueue.mockClear()
  for (const action of ['deleted', 'created']) {
    bus.on(`business_rules.${entity}.${action}`, async (payload) => { received.push({ action, payload }) })
  }
  const flush = async (commit: boolean) => {
    const args = { em: manager, transaction }
    if (commit) await transactionCommitSubscriber.afterTransactionCommit!(args)
    else await transactionCommitSubscriber.afterTransactionRollback!(args)
    await engine.flushOrmEntityChanges()
    transaction = {}
  }
  ctx.beforeTransactionalWrite = async () => { throw new Error('veto') }
  await expect(execute(command, input)).rejects.toThrow('veto')
  await flush(false)
  expect(em.flush).not.toHaveBeenCalled()
  ctx.beforeTransactionalWrite = undefined
  await execute(command, input)
  await flush(false)
  expect(received).toEqual([])
  expect(mockEnqueue).not.toHaveBeenCalled()
  if ('deletedAt' in row) row.deletedAt = null
  const change = await execute(command, input)
  await engine.flushOrmEntityChanges()
  expect(received).toEqual([])
  await flush(true)
  const payload = { ...scope, id: row.id }
  expect(received).toEqual([{ action: 'deleted', payload }])
  if (removal) em.findOne.mockResolvedValueOnce(ruleSet).mockResolvedValueOnce(rule).mockResolvedValueOnce(null)
  await change.undo()
  await flush(true)
  expect(received).toEqual([{ action: 'deleted', payload }, { action: 'created', payload }])
  for (const action of ['deleted', 'created']) {
    expect(mockEnqueue).toHaveBeenCalledWith(expect.objectContaining({ event: `business_rules.${entity}.${action}`, payload }))
  }
})

test('updates and undo restore rule dates without returning configuration in the command result', async () => {
  const { em, execute, mark, cache } = fixture()
  const date = new Date('2025-01-01T00:00:00Z')
  const rule = Object.assign(new BusinessRule(), { ...scope, id, effectiveFrom: date, priority: 12 })
  em.findOne.mockResolvedValue(rule)
  const change = await execute('business_rules.rule.update', { id, effectiveFrom: null, priority: 0 })
  expect(change.result).toEqual({ id })
  expect(rule).toMatchObject({ effectiveFrom: null, priority: 0 })
  await change.undo()
  expect(rule).toMatchObject({ effectiveFrom: date, priority: 12 })
  expect(cache.deleteByTags).toHaveBeenCalledTimes(2)
  expect(mark).toHaveBeenCalledTimes(2)
  expect(mark).toHaveBeenCalledWith(expect.objectContaining({
    action: 'updated', identifiers: { id, ...scope },
    events: { module: 'business_rules', entity: 'rule', persistent: true },
    indexer: expect.objectContaining({ entityType: 'business_rules:business_rule' }),
  }))
})

test('replay checks current access, tenant, organization and version before changing a rule set', async () => {
  const { em, execute, ctx, userHasAllFeatures, mark } = fixture()
  const set = Object.assign(new RuleSet(), { ...scope, id: ruleSetId, enabled: true })
  em.findOne.mockResolvedValue(set)
  const change = await execute('business_rules.rule_set.update', { id: ruleSetId, enabled: false })
  userHasAllFeatures.mockResolvedValueOnce(false)
  await expect(change.undo()).rejects.toMatchObject({ status: 403 })
  expect(userHasAllFeatures).toHaveBeenCalledWith('actor', ['business_rules.manage_sets'], scope)
  ctx.selectedOrganizationId = id
  await expect(change.undo()).rejects.toMatchObject({ status: 403 })
  ctx.selectedOrganizationId = organizationId
  ctx.auth!.tenantId = id
  await expect(change.undo()).rejects.toMatchObject({ status: 403 })
  ctx.auth!.tenantId = tenantId
  set.description = 'Competing change'
  set.updatedAt = new Date(set.updatedAt.getTime() + 1000)
  await expect(change.undo()).rejects.toMatchObject({ status: 409 })
  expect(set.enabled).toBe(false)
  expect(mark).toHaveBeenCalledTimes(1)
})

test.each(['rule', 'rule_set'])('successive %s undos accept restored state but reject a competing edit', async (entity) => {
  const { em, execute } = fixture()
  const row = Object.assign(entity === 'rule' ? new BusinessRule() : new RuleSet(), {
    ...scope, id, description: 'original',
  })
  em.findOne.mockResolvedValue(row)
  em.flush.mockImplementation(async () => { row.updatedAt = new Date(row.updatedAt.getTime() + 1000) })
  const edit = (description: string) => execute(`business_rules.${entity}.update`, { id, description })
  const a = await edit('A')
  const b = await edit('B')
  await b.undo()
  expect(row.description).toBe('A')
  await a.undo()
  expect(row.description).toBe('original')
  await a.redo()
  expect(row.description).toBe('A')
  await b.redo()
  expect(row.description).toBe('B')
  const c = await edit('C')
  await edit('D')
  await expect(c.undo()).rejects.toMatchObject({ status: 409 })
  expect(row.description).toBe('D')
})

describe.each(['rule', 'rule_set'])('%s replay', (entity) => {
  test.each(['update', 'delete'])('redo of %s rejects another actor’s intervening change without effects', async (action) => {
    const { em, execute, ctx, mark } = fixture()
    const row = Object.assign(entity === 'rule' ? new BusinessRule() : new RuleSet(), {
      ...scope, id, description: 'original', deletedAt: null,
    })
    em.findOne.mockResolvedValue(row)
    const change = await execute(`business_rules.${entity}.${action}`, { id, description: 'first' })
    await change.undo()
    expect(row).toMatchObject({ description: 'original', deletedAt: null })
    ctx.auth!.sub = 'other'
    await execute(`business_rules.${entity}.update`, { id, description: 'other' })
    ctx.auth!.sub = 'actor'
    em.flush.mockClear()
    em.assign.mockClear()
    mark.mockClear()
    await expect(change.redo()).rejects.toMatchObject({ status: 409 })
    expect(row).toMatchObject({ description: 'other', deletedAt: null })
    expect(em.assign).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(mark).not.toHaveBeenCalled()
  })

  test('redo of creation restores only an unchanged soft-deleted record', async () => {
    const { em, execute, mark } = fixture()
    const fields = entity === 'rule'
      ? { ruleId: 'rule', ruleName: 'Sample', entityType: 'WorkOrder', ruleType: 'GUARD' }
      : { setId: 'set', setName: 'Sample' }
    const row = Object.assign(entity === 'rule' ? new BusinessRule() : new RuleSet(), fields, { ...scope, id })
    em.create.mockReturnValue(row)
    em.findOne.mockResolvedValue(row)
    const change = await execute(`business_rules.${entity}.create`, fields)
    await change.undo()
    await change.redo()
    expect(row.deletedAt).toBeNull()
    await change.undo()
    row.description = 'changed'
    em.flush.mockClear()
    mark.mockClear()
    await expect(change.redo()).rejects.toMatchObject({ status: 409 })
    expect(row.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).not.toHaveBeenCalled()
    expect(mark).not.toHaveBeenCalled()
  })
})

describe.each(['add', 'remove'])('member %s replay', (action) => {
  test.each([{}, { sequence: 7 }, { enabled: false }])('removal checks the whole snapshot after %j', async (patch) => {
    const { em, execute, ctx, mark } = fixture()
    const rule = Object.assign(new BusinessRule(), { ...scope, id })
    const ruleSet = Object.assign(new RuleSet(), { ...scope, id: ruleSetId })
    const member = Object.assign(new RuleSetMember(), { ...scope, id: memberId, rule, ruleSet, sequence: 1, enabled: true })
    em.create.mockReturnValue(member)
    if (action === 'remove') em.findOne.mockResolvedValueOnce(member)
    em.findOne.mockResolvedValueOnce(ruleSet).mockResolvedValueOnce(rule).mockResolvedValueOnce(null).mockResolvedValue(member)
    const change = await execute(`business_rules.rule_set_member.${action}`, {
      memberId, ruleSetId, ruleId: id, sequence: 1, enabled: true,
    })
    if (action === 'remove') await change.undo()
    const replay = action === 'remove' ? change.redo : change.undo
    if (Object.keys(patch).length) {
      ctx.auth!.sub = 'other'
      await execute('business_rules.rule_set_member.update', { memberId, ruleSetId, ...patch })
      ctx.auth!.sub = 'actor'
    }
    em.remove.mockClear()
    em.flush.mockClear()
    mark.mockClear()
    if (!Object.keys(patch).length) {
      await replay()
      expect(em.remove).toHaveBeenCalledWith(member)
      expect(mark).toHaveBeenCalledWith(expect.objectContaining({ action: 'deleted' }))
      return
    }
    await expect(replay()).rejects.toMatchObject({ status: 409 })
    expect(member).toMatchObject(patch)
    expect(em.remove).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(mark).not.toHaveBeenCalled()
  })
})

test('member replay preserves another manager’s toggle and rejects a conflicting reorder', async () => {
  const { em, ctx, execute } = fixture()
  const member = Object.assign(new RuleSetMember(), { ...scope, id: memberId, sequence: 1, enabled: true })
  em.findOne.mockResolvedValue(member)
  const edit = (patch: Record<string, unknown>) => execute('business_rules.rule_set_member.update', { memberId, ruleSetId, ...patch })
  const reorder = await edit({ sequence: 2, enabled: true })
  ctx.auth!.sub = 'other'
  await edit({ enabled: false })
  ctx.auth!.sub = 'actor'
  await reorder.undo()
  expect(member).toMatchObject({ sequence: 1, enabled: false })
  await reorder.redo()
  expect(member).toMatchObject({ sequence: 2, enabled: false })
  ctx.auth!.sub = 'other'
  await edit({ sequence: 3 })
  ctx.auth!.sub = 'actor'
  await expect(reorder.undo()).rejects.toMatchObject({ status: 409 })
  expect(member.sequence).toBe(3)
})

test.each(['rule', 'rule_set'])('stale %s edits and deletes do not commit or enqueue effects', async (entity) => {
  const { em, ctx, execute, mark } = fixture()
  em.findOne.mockResolvedValue({ ...scope, id, updatedAt: new Date('2025-01-02') })
  ctx.request = new Request('http://localhost', { headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2025-01-01T00:00:00.000Z' } })
  for (const action of ['update', 'delete']) {
    await expect(execute(`business_rules.${entity}.${action}`, { id })).rejects.toMatchObject({ status: 409 })
  }
  expect(em.flush).not.toHaveBeenCalled()
  expect(mark).not.toHaveBeenCalled()
})

test('undo of member removal restores the same scoped membership, ordering and enabled flag', async () => {
  const { em, execute, mark } = fixture()
  const rule = Object.assign(new BusinessRule(), { ...scope, id })
  const ruleSet = Object.assign(new RuleSet(), { ...scope, id: ruleSetId })
  const member = Object.assign(new RuleSetMember(), { ...scope, id: memberId, rule, ruleSet, sequence: 6, enabled: false })
  em.findOne.mockResolvedValueOnce(member).mockResolvedValueOnce(ruleSet).mockResolvedValueOnce(rule).mockResolvedValueOnce(null)
  const change = await execute('business_rules.rule_set_member.remove', { memberId, ruleSetId })
  await change.undo()
  expect(em.create).toHaveBeenCalledWith(RuleSetMember, { ...scope, id: memberId, rule, ruleSet, sequence: 6, enabled: false })
  expect(mark.mock.calls.map(([effect]) => effect.action)).toEqual(['deleted', 'created'])
  for (const [effect] of mark.mock.calls) {
    expect(effect.identifiers).toEqual({ ...scope, id: memberId })
    expect(eventsConfig.events).toContainEqual(expect.objectContaining({
      id: `${effect.events.module}.${effect.events.entity}.${effect.action}`, category: 'crud',
    }))
  }
})

test.each(['delete', 'create'])('restoring a rule after %s conflicts when another active rule has reused its ID', async (action) => {
  const { em, execute, mark } = fixture()
  const fields = { ruleId: 'RULE_REUSED', ruleName: 'Sample', entityType: 'WorkOrder', ruleType: 'GUARD' }
  const rule = Object.assign(new BusinessRule(), fields, { ...scope, id })
  em.create.mockReturnValue(rule)
  em.findOne.mockResolvedValue(rule)
  const change = await execute(`business_rules.rule.${action}`, action === 'create' ? fields : { id })
  if (action === 'create') await change.undo()
  mark.mockClear()
  em.flush.mockRejectedValueOnce(Object.assign(new Error('duplicate active Rule ID'), {
    code: '23505', constraint: 'business_rules_rule_id_tenant_id_unique',
  }))
  await expect(action === 'create' ? change.redo() : change.undo()).rejects.toMatchObject({ status: 409 })
  expect(mark).not.toHaveBeenCalled()
})

test('undo and redo of rule rename map unique violation on the Rule ID constraint to 409 undoConflict', async () => {
  const { em, execute } = fixture()
  const rule = Object.assign(new BusinessRule(), { ...scope, id, ruleId: 'RULE_OLD', ruleName: 'Sample' })
  em.findOne.mockResolvedValue(rule)
  const change = await execute('business_rules.rule.update', { id, ruleId: 'RULE_NEW' })
  expect(rule.ruleId).toBe('RULE_NEW')
  const duplicateRuleIdError = Object.assign(
    new Error('duplicate key value violates unique constraint "business_rules_rule_id_tenant_id_unique"'),
    { code: '23505', constraint: 'business_rules_rule_id_tenant_id_unique' },
  )
  em.flush.mockRejectedValueOnce(duplicateRuleIdError)
  await expect(change.undo()).rejects.toMatchObject({ status: 409 })

  // Succeed undo, then verify redo also maps the Rule ID unique violation to 409
  rule.ruleId = 'RULE_NEW'
  await change.undo()
  expect(rule.ruleId).toBe('RULE_OLD')
  em.flush.mockRejectedValueOnce(duplicateRuleIdError)
  await expect(change.redo()).rejects.toMatchObject({ status: 409 })

  const unrelatedUniqueError = Object.assign(
    new Error('duplicate key value violates unique constraint "business_rules_pkey"'),
    { code: '23505', constraint: 'business_rules_pkey' },
  )
  rule.ruleId = 'RULE_OLD'
  em.flush.mockRejectedValueOnce(unrelatedUniqueError)
  await expect(change.redo()).rejects.toBe(unrelatedUniqueError)
})

test('writeHandlers stamps declarative replayAuthorization and prefers transactional RBAC', async () => {
  for (const action of ['create', 'update', 'delete'] as const) {
    expect(commandRegistry.get(`business_rules.rule.${action}`)?.replayAuthorization).toEqual({
      features: ['business_rules.manage'],
      canReplay: expect.any(Function),
    })
    expect(commandRegistry.get(`business_rules.rule_set.${action}`)?.replayAuthorization).toEqual({
      features: ['business_rules.manage_sets'],
      canReplay: expect.any(Function),
    })
  }
  for (const action of ['add', 'update', 'remove'] as const) {
    expect(commandRegistry.get(`business_rules.rule_set_member.${action}`)?.replayAuthorization).toEqual({
      features: ['business_rules.manage_sets'],
      canReplay: expect.any(Function),
    })
  }

  const { em, ctx } = fixture()
  const userHasAllFeaturesWithEntityManager = jest.fn(async () => false)
  const userHasAllFeatures = jest.fn(async () => true)
  ctx.container.register({
    rbacService: asValue({ userHasAllFeaturesWithEntityManager, userHasAllFeatures }),
  })
  const handler = commandRegistry.get('business_rules.rule.update')!
  await expect(
    handler.authorizeReplay!({
      operation: 'undo',
      ctx,
      input: { id },
      logEntry: { ...scope, resourceId: id },
    }),
  ).rejects.toMatchObject({ status: 403 })
  expect(userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(em, 'actor', ['business_rules.manage'], scope)
  expect(userHasAllFeatures).not.toHaveBeenCalled()
})

describe.each([
  ['business_rules.rule.update', 'business_rules.manage'],
  ['business_rules.rule_set.create', 'business_rules.manage_sets'],
  ['business_rules.rule_set_member.remove', 'business_rules.manage_sets'],
])('%s replay preview matches enforcement', (commandId, feature) => {
  const childOrganizationId = '123e4567-e89b-12d3-a456-426614174099'

  test.each([
    { label: 'selected organization with the feature', logOrganizationId: organizationId, granted: true, allowed: true },
    { label: 'visible child organization that is not selected', logOrganizationId: childOrganizationId, granted: true, allowed: false },
    { label: 'missing feature', logOrganizationId: organizationId, granted: false, allowed: false },
  ])('$label', async ({ logOrganizationId, granted, allowed }) => {
    const { em, ctx, mark } = fixture()
    ctx.organizationIds = [organizationId, childOrganizationId]
    ctx.organizationScope = {
      tenantId, selectedId: organizationId, filterIds: [organizationId, childOrganizationId], allowedIds: null,
    }
    const userHasAllFeatures = jest.fn(async (_userId: string, required: string[]) =>
      granted && required.every((entry) => entry === feature))
    const rbacService = { userHasAllFeatures }
    ctx.container.register({ rbacService: asValue(rbacService) })
    const handler = commandRegistry.get(commandId)!
    const logEntry: CommandUndoLogEntry = { commandId, tenantId, organizationId: logOrganizationId, resourceId: id }

    for (const operation of ['undo', 'redo'] as const) {
      const preview = await evaluateCommandReplayAuthorization({
        handler, operation, logEntry, ctx, em, rbacService, mode: 'preview',
      })
      const enforced = await Promise.resolve(handler.authorizeReplay!({ operation, ctx, input: { id }, logEntry }))
        .then(() => true, (err: { status?: number }) => {
          expect(err).toMatchObject({ status: 403 })
          return false
        })
      expect(enforced).toBe(allowed)
      expect(preview.allowed).toBe(enforced)
    }
    expect(em.flush).not.toHaveBeenCalled()
    expect(mark).not.toHaveBeenCalled()
  })
})
