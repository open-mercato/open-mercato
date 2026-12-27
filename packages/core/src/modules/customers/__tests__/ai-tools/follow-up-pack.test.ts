import './scope-fixture'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runCustomerApi } from '../../ai-tools/api-operation'
import followUpAiTools from '../../ai-tools/follow-up-pack'
import { requireInteractionUsersInScope } from '../../lib/interactionUsers'
import { CustomerEntity, CustomerInteraction } from '../../data/entities'
import { makeCtx } from './shared'
import type { CustomersToolContext } from '../../ai-tools/types'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(), findWithDecryption: jest.fn(),
}))
jest.mock('../../ai-tools/api-operation', () => ({ runCustomerApi: jest.fn() }))
jest.mock('../../lib/interactionUsers', () => ({ requireInteractionUsersInScope: jest.fn() }))
jest.mock('../../lib/interactionFeatureFlags', () => ({
  resolveCustomerInteractionFeatureFlags: jest.fn(async () => ({ unified: true, legacyAdapters: false, externalSync: false })),
}))

const interactionId = 'c60508e1-1fd0-4506-8a53-1b2580c03ba7'
const ownerUserId = '36cf169e-aa1c-4c8f-a429-07c55404eb4e'
const dealId = '380c50b9-addd-4817-aac7-de32dd081276'
const updatedAt = '2026-07-01T10:00:00.000Z'
const date = { scheduledAt: '2027-03-20T14:30:00+01:00', timezone: 'Europe/Warsaw' }
const record = {
  id: interactionId, tenantId: 'tenant-1', organizationId: 'org-1', dealId, title: 'Call',
  status: 'awaiting_customer', interactionType: 'call', updatedAt: new Date(updatedAt),
  scheduledAt: new Date('2026-08-03T08:30:00Z'),
}
const api = jest.mocked(runCustomerApi)
const one = jest.mocked(findOneWithDecryption)
const many = jest.mocked(findWithDecryption)
const context = () => makeCtx({ userId: ownerUserId }) as unknown as CustomersToolContext

function tool(name: string) {
  const match = followUpAiTools.find((candidate) => candidate.name === `customers.${name}`)
  if (!match) throw new Error(`Missing tool ${name}`)
  return match
}

beforeEach(() => {
  jest.clearAllMocks()
  one.mockResolvedValue(record)
  many.mockResolvedValue([])
  api.mockResolvedValue({ ok: true })
})

it('reconciles an interaction even after completion without exposing mail or unrelated records', async () => {
  const read = tool('get_interaction')
  expect(read.requiredFeatures).toEqual(['customers.interactions.view'])
  expect(read.isMutation).toBe(false)
  const input = { interactionId }
  one.mockResolvedValueOnce({ ...record, status: 'done', ownerUserId })
  await expect(read.handler(input, context())).resolves.toMatchObject({
    id: interactionId, ownerUserId, dealId, status: 'done', scheduledAt: record.scheduledAt.toISOString(),
  })
  for (const change of [{ id: dealId }, { interactionType: 'email' }, { organizationId: 'other' }, { deletedAt: new Date() }]) {
    one.mockResolvedValueOnce({ ...record, ...change })
    await expect(read.handler(input, context())).rejects.toMatchObject({ status: 404 })
  }
  expect(api).not.toHaveBeenCalled()
})

it('schedules a task against a scoped deal, previewing the owner, due time, priority and version', async () => {
  const ctx = context()
  one.mockResolvedValue({ ...record, id: dealId })
  api.mockResolvedValue({ id: interactionId })
  const schedule = tool('schedule_interaction')
  const input = { ...date, ownerUserId, interactionType: 'task', title: 'Onboard', dealId, priority: 75 }
  const normalized = { ...input, scheduledAt: '2027-03-20T13:30:00.000Z', status: 'planned' }
  await expect(schedule.loadBeforeRecord?.(input, ctx)).resolves.toMatchObject({
    recordId: dealId, recordVersion: updatedAt, before: {}, after: normalized,
  })
  expect(api).not.toHaveBeenCalled()
  await expect(schedule.handler(input, ctx)).resolves.toMatchObject({ interactionId })
  expect(api).toHaveBeenCalledWith(ctx, {
    method: 'POST', path: '/customers/interactions',
    body: { ...normalized, tenantId: ctx.tenantId, organizationId: ctx.organizationId, enforceSelectableType: true },
  }, schedule)
  expect(requireInteractionUsersInScope).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    tenantId: ctx.tenantId, organizationId: ctx.organizationId,
  }), expect.objectContaining({ ownerUserId }))
})

it('rechecks the won deal, view permission and version for a linked onboarding task without passing the condition to the API', async () => {
  const personId = 'c60508e1-1fd0-4506-8a53-1b2580c03ba8'
  const schedule = tool('schedule_interaction')
  const input = { ...date, ownerUserId, interactionType: 'task', title: 'Onboard', dealId, personId, requiredDealState: 'won' }
  const ctx = context()
  const setDeal = (state: object) => one.mockImplementation(async (_em, entity) => entity === CustomerEntity
    ? { ...record, id: personId, kind: 'person' }
    : { ...record, id: dealId, closureOutcome: 'won', ...state })
  setDeal({})
  expect(schedule.inputSchema.safeParse({ ...input, dealId: undefined }).success).toBe(false)
  await expect(schedule.loadBeforeRecord?.(input, { ...ctx, userFeatures: ['customers.interactions.manage'] }))
    .rejects.toMatchObject({ status: 403 })
  await expect(schedule.loadBeforeRecord?.(input, ctx)).resolves.toMatchObject({
    recordId: dealId, recordVersion: updatedAt, after: { entityId: personId, dealId, requiredDealState: 'won' },
  })
  const approved = { ...ctx, expectedRecordVersions: { [dealId]: updatedAt } }
  for (const change of [{ closureOutcome: null }, { closureOutcome: 'lost' }, { updatedAt: new Date('2027-01-01') }]) {
    setDeal(change)
    await expect(schedule.loadBeforeRecord?.(input, approved)).rejects.toBeInstanceOf(CrudHttpError)
    await expect(schedule.handler(input, approved)).rejects.toMatchObject({ status: 409 })
  }
  expect(api).not.toHaveBeenCalled()
  setDeal({})
  api.mockResolvedValue({ id: interactionId })
  await schedule.handler(input, approved)
  expect(api.mock.calls[0][1].body).toMatchObject({ entityId: personId, dealId })
  expect(api.mock.calls[0][1].body).not.toHaveProperty('requiredDealState')
  const followUp = { ...input, requiredDealState: 'open' }
  setDeal({ status: 'open', closureOutcome: null, closedAt: null })
  await expect(schedule.loadBeforeRecord?.(followUp, ctx)).resolves.toMatchObject({
    after: { requiredDealState: 'open' },
  })
  setDeal({ status: 'lost', closureOutcome: 'lost', closedAt: new Date() })
  await expect(schedule.handler(followUp, approved)).rejects.toMatchObject({ status: 409 })
  expect(api).toHaveBeenCalledTimes(1)
})

it('rejects invalid time zones, nonexistent local times, unscoped owners and arbitrary API fields', async () => {
  const schedule = tool('schedule_interaction')
  const input = { ...date, ownerUserId, interactionType: 'task', title: 'Onboard' }
  await expect(schedule.loadBeforeRecord!({ ...input, scheduledAt: '2027-03-28T02:30:00+01:00' }, context()))
    .rejects.toMatchObject({ status: 400, body: { error: 'UTC offset does not match the appointment time zone' } })
  for (const patch of [
    { timezone: 'X/Unknown' }, { scheduledAt: '2027-03-28T02:30:00+01:00' },
    { scheduledAt: '2027-03-20T14:30:00' }, { interactionType: 'email' }, { tenantId: 'other' },
  ]) await expect(schedule.handler({ ...input, ...patch }, context())).rejects.toThrow()
  jest.mocked(requireInteractionUsersInScope).mockRejectedValueOnce(new Error('Owner unavailable'))
  await expect(schedule.handler(input, context())).rejects.toThrow('Owner unavailable')
  expect(api).not.toHaveBeenCalled()
})

it.each([
  ['assign', { ownerUserId }, 'PUT', '/customers/interactions', { ownerUserId }],
  ['reschedule', date, 'PUT', '/customers/interactions', { ...date, scheduledAt: '2027-03-20T13:30:00.000Z' }],
  ['complete', { occurredAt: updatedAt }, 'POST', '/customers/interactions/complete', { occurredAt: updatedAt }],
  ['cancel', {}, 'POST', '/customers/interactions/cancel', {}],
] as const)('uses the specific %s command route, confirmed version and approved fields only', async (operation, patch, method, path, body) => {
  const change = tool(`${operation}_interaction`)
  const input = { interactionId, ...patch }
  const ctx = { ...context(), expectedRecordVersions: { [interactionId]: updatedAt } }
  expect(change.requiredFeatures).toEqual(['customers.interactions.view', 'customers.interactions.manage'])
  await expect(change.loadBeforeRecord?.(input, ctx)).resolves.toMatchObject({
    recordId: interactionId, recordVersion: updatedAt, before: { title: 'Call' },
    after: operation === 'complete' ? { status: 'done' } : operation === 'cancel' ? { status: 'canceled' } : body,
  })
  expect(api).not.toHaveBeenCalled()
  await change.handler(input, ctx)
  expect(api).toHaveBeenCalledWith(ctx, { method, path, body: { id: interactionId, ...body }, expectedUpdatedAt: updatedAt }, change)
  await expect(change.handler({ ...input, status: 'done' }, ctx)).rejects.toThrow()
  one.mockResolvedValueOnce({ ...record, updatedAt: new Date('2027-01-01') })
  await expect(change.handler(input, ctx)).rejects.toThrow('stale_version')
  expect(api).toHaveBeenCalledTimes(1)
})

it('never changes closed interactions, hidden email or cross-organization work', async () => {
  const cancel = tool('cancel_interaction')
  for (const denied of [{ status: 'done' }, { status: 'canceled' }, { status: 'completed' }, { interactionType: 'email' }, { organizationId: 'other' }]) {
    one.mockResolvedValueOnce({ ...record, ...denied })
    await expect(cancel.handler({ interactionId }, context())).rejects.toThrow()
  }
  expect(api).not.toHaveBeenCalled()
})

it('sends the correct half-hour offset and local date across midnight to the conflict route', async () => {
  const conflicts = tool('check_interaction_conflicts')
  const ctx = context()
  api.mockResolvedValue({ result: { conflicts: [{ id: interactionId, title: 'Other meeting', type: 'meeting', startsAt: updatedAt }] } })
  await expect(conflicts.handler({
    scheduledAt: '2027-01-03T19:00:00Z', timezone: 'Asia/Kolkata', durationMinutes: 45, ownerUserId, excludeId: interactionId,
  }, ctx)).resolves.toMatchObject({ hasConflicts: true, conflicts: [{ id: interactionId }] })
  expect(api).toHaveBeenCalledWith(ctx, {
    method: 'GET', path: '/customers/interactions/conflicts',
    query: { date: '2027-01-04', startTime: '00:30', timezoneOffsetMinutes: 330, duration: 45, userId: ownerUserId, excludeId: interactionId },
  }, conflicts)
})

it('pages overdue work by a stable cutoff and returns the total across all pages', async () => {
  const ctx = makeCtx({ userId: ownerUserId })
  ctx.em.count.mockResolvedValue(45)
  many.mockResolvedValue([record])
  const input = { ownerUserId: 'me', asOf: '2027-01-01T12:00:00Z', offset: 2, limit: 1, timezone: 'Europe/Warsaw' }
  const result = await tool('list_overdue_interactions').handler(input, ctx as never)
  expect(result).toMatchObject({
    items: [{ id: interactionId, localDue: { date: '2026-08-03', time: '10:30' } }], total: 45, hasMore: true,
  })
  const [, entity, where, options] = many.mock.calls[0]
  expect(entity).toBe(CustomerInteraction)
  expect(where).toMatchObject({
    tenantId: 'tenant-1', organizationId: { $in: ['org-1'] }, deletedAt: null, ownerUserId,
    scheduledAt: { $lt: new Date(input.asOf) }, status: { $nin: ['done', 'canceled', 'completed'] },
  })
  expect(options).toMatchObject({ limit: 1, offset: 2, orderBy: { scheduledAt: 'ASC', id: 'ASC' } })
  expect(ctx.em.count).toHaveBeenCalledWith(CustomerInteraction, where)
})

it('counts and pages only rows whose parent and interaction are readable', async () => {
  const fixture = createRecordAccessFixture({ decisions: { 'customers:customer_deal': { kind: 'deny', reason: 'restricted' } } })
  const ctx = makeCtx()
  ctx.container.resolve.mockImplementation((name: string) => {
    if (name === 'accessScopeQueryHook') return fixture.queryHook
    if (name === 'accessScopeFieldHook') return fixture.fieldHook
    if (name === 'em') return ctx.em
    return undefined
  })
  many.mockResolvedValue([record, { ...record, id: 'visible', dealId: null }, { ...record, id: 'second', dealId: null }])
  await expect(tool('list_overdue_interactions').handler({ limit: 1 }, ctx as never)).resolves.toMatchObject({
    total: 2, items: [{ id: 'visible' }],
  })
  expect(ctx.em.count).not.toHaveBeenCalled()
  await expect(tool('cancel_interaction').handler({ interactionId }, ctx as never)).rejects.toThrow('unavailable')
  expect(api).not.toHaveBeenCalled()
})

it('denies scheduling queries that would infer a restricted due date or unverified staff identity', async () => {
  const fixture = createRecordAccessFixture({
    fieldLevels: { 'customers:customer_interaction': { scheduled_at: 'masked' } },
  })
  const ctx = makeCtx({ userId: ownerUserId })
  ctx.container.resolve.mockImplementation((name: string) => {
    if (name === 'accessScopeFieldHook') return fixture.fieldHook
    if (name === 'em') return ctx.em
    return undefined
  })
  await expect(tool('list_overdue_interactions').handler({}, ctx as never)).rejects.toThrow()
  await expect(tool('check_interaction_conflicts').handler(date, ctx as never)).rejects.toThrow()
  const plainKey = { ...context(), principalApiKeyId: 'key-1' }
  await expect(tool('list_overdue_interactions').handler({ ownerUserId: 'me' }, plainKey)).resolves.toMatchObject({ total: 0 })
  await expect(tool('check_interaction_conflicts').handler(date, plainKey)).rejects.toThrow('ownerUserId')
  expect(many).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
})

it('exposes only selectable types and the effective compatibility flags', async () => {
  api.mockResolvedValue({ items: [
    { key: 'task', label: 'Task', selectable: true, behavior: { baseKind: 'task', fields: {} } },
    { key: 'retired', selectable: false }, { key: 'email', selectable: true },
  ] })
  await expect(tool('get_interaction_settings').handler({}, context())).resolves.toMatchObject({
    settings: { unified: true, legacyAdapters: false }, types: [{ key: 'task' }],
  })
})
