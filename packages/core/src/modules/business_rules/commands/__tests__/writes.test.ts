import { asValue, createContainer } from 'awilix'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands/types'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { createMockCache, createMockEntityManager } from '../../api/__tests__/test-helpers'
import { BusinessRule, RuleSet, RuleSetMember } from '../../data/entities'
import { eventsConfig } from '../../events'
import '../rules'
import '../sets'
import '../members'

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
  ctx.auth!.orgId = id
  await expect(change.undo()).rejects.toMatchObject({ status: 403 })
  ctx.auth!.orgId = organizationId
  ctx.auth!.tenantId = id
  await expect(change.undo()).rejects.toMatchObject({ status: 403 })
  ctx.auth!.tenantId = tenantId
  set.updatedAt = new Date(set.updatedAt.getTime() + 1000)
  await expect(change.undo()).rejects.toMatchObject({ status: 409 })
  expect(set.enabled).toBe(false)
  expect(mark).toHaveBeenCalledTimes(1)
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
