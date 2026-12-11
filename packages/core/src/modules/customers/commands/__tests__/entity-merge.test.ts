const loadRecords = jest.fn()
const preflight = jest.fn()
const features = jest.fn()
const references = jest.fn()
const participants = jest.fn()
const setFields = jest.fn()
const effects = jest.fn()
const lock = jest.fn()
const previews = jest.fn()
const events = jest.fn()
const invalidate = jest.fn()
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({ resolveTranslations: async () => ({
  translate: (key: string, _fallback?: string, params?: Record<string, string>) => params ? `${key} ${JSON.stringify(params)}` : key,
}) }))
jest.mock('@open-mercato/shared/lib/commands', () => ({ registerCommand: jest.fn() }))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'), emitCrudSideEffects: (...args: unknown[]) => effects(...args),
}))
jest.mock('@open-mercato/shared/lib/data/engine', () => ({ DefaultDataEngine: jest.fn().mockImplementation(() => ({ setCustomFields: setFields })) }))
jest.mock('@open-mercato/shared/lib/entities/reference-lock', () => ({ lockEntityReferences: (...args: unknown[]) => lock(...args) }))
jest.mock('@open-mercato/shared/lib/entities/merge-participants', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/entities/merge-participants'),
  listEntityMergeParticipants: () => participants(),
}))
jest.mock('../../lib/entityMergeRecords', () => ({
  ...jest.requireActual('../../lib/entityMergeRecords'), loadCustomerMergeRecords: (...args: unknown[]) => loadRecords(...args),
  loadCustomerMergePreviews: (...args: unknown[]) => previews(...args),
}))
jest.mock('../../lib/entityMergePreflight', () => ({ customerMergeFeatureCheck: () => features, customerMergePreflight: () => preflight() }))
jest.mock('../../lib/entityMergeReferences', () => ({ mergeCustomerReferences: (...args: unknown[]) => references(...args) }))
jest.mock('../../lib/personCompanies', () => ({ syncLegacyPrimaryCompanyLink: jest.fn() }))
jest.mock('../../lib/customFieldRouting', () => ({
  CUSTOMER_ENTITY_ID: 'customers:customer_entity', PERSON_ENTITY_ID: 'customers:customer_person_profile', COMPANY_ENTITY_ID: 'customers:customer_company_profile',
  resolvePersonCustomFieldRouting: async () => new Map(), resolveCompanyCustomFieldRouting: async () => new Map(),
}))
jest.mock('../../lib/dealMergeEffects', () => ({ markDealMergeEffects: jest.fn(), readDealMergeMovedVersion: async () => '2026-12-01T10:00:00Z' }))
jest.mock('../shared', () => ({ emitQueryIndexUpsertEvents: jest.fn(), emitQueryIndexDeleteEvents: jest.fn() }))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({ invalidateCrudCache: (...args: unknown[]) => invalidate(...args) }))
jest.mock('../../events', () => ({ emitCustomersEvent: (...args: unknown[]) => events(...args) }))

import type { CommandExecutionContext } from '@open-mercato/shared/lib/commands'
import { mergePeopleCommand } from '../entity-merge'
import { customerMergeFields } from '../../lib/entityMergeRecords'
import { CustomerComment, CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import { personMergeRequestSchema } from '../../data/validators'

const survivorId = '11111111-1111-4111-8111-111111111111'
const sourceId = '22222222-2222-4222-8222-222222222222'
const tenantId = '33333333-3333-4333-8333-333333333333'
const organizationId = '44444444-4444-4444-8444-444444444444'
const version = '2026-12-01T10:00:00.000Z'
const noteId = '55555555-5555-4555-8555-555555555555'
function harness() {
  const records = [survivorId, sourceId].map((id) => ({
    entity: Object.assign(new CustomerEntity(), { id, kind: 'person', displayName: id, isActive: true, tenantId, organizationId, updatedAt: new Date(version) }),
    profile: Object.assign(new CustomerPersonProfile(), { id: id.replace('1111-', 'aaaa-'), updatedAt: new Date(version) }), billing: null,
  }))
  const em = { begin: jest.fn(), flush: jest.fn(), commit: jest.fn(), rollback: jest.fn(), nativeDelete: jest.fn(), persist: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: noteId, ...data })) }
  const container = { resolve: jest.fn((name: string) => name === 'em' ? { fork: () => em } : {}), hasRegistration: () => false }
  const ctx = { container, auth: { sub: survivorId, tenantId, orgId: organizationId }, selectedOrganizationId: organizationId } as unknown as CommandExecutionContext
  const input = personMergeRequestSchema.parse({ leftId: survivorId, rightId: sourceId, survivorId, sourceId,
    survivorUpdatedAt: version, sourceUpdatedAt: version, customFields: {}, primaryAddressId: null,
    confirmations: [], choices: {}, values: customerMergeFields(records[0]),
  })
  loadRecords.mockResolvedValue(records)
  previews.mockImplementation(async (_em: unknown, _kind: unknown, loaded: typeof records) => loaded.map((record) => ({
    id: record.entity.id, fields: customerMergeFields(record), fieldLabels: {}, customFields: {},
  })))
  preflight.mockResolvedValue({ blockers: [], confirmations: [], choices: [], notes: [] })
  features.mockResolvedValue(true)
  effects.mockResolvedValue(undefined)
  participants.mockReturnValue([])
  references.mockResolvedValue({ moved: { activities: [], comments: [], interactions: [] }, changedAddresses: [], changedDeals: [], changedPeople: [] })
  return { em, ctx, input, records }
}
beforeEach(() => jest.clearAllMocks())

test('requires dedicated merge privilege before starting a transaction', async () => {
  const { ctx, input, em } = harness()
  features.mockResolvedValue(false)
  await expect(mergePeopleCommand.execute(input, ctx)).rejects.toMatchObject({ status: 403 })
  expect(em.begin).not.toHaveBeenCalled()
})
test('rejects changed customers before references or custom fields are written', async () => {
  const { ctx, input, em, records } = harness()
  records[1].entity.updatedAt = new Date('2026-12-01T11:00:00Z')
  await expect(mergePeopleCommand.execute(input, ctx)).rejects.toMatchObject({ status: 409 })
  expect(em.rollback).toHaveBeenCalledTimes(1)
  expect(references).not.toHaveBeenCalled()
  expect(setFields).not.toHaveBeenCalled()
})
test('rejects stale price membership before any merge mutation', async () => {
  const { ctx, input, em } = harness()
  const rows = [{ id: survivorId, updatedAt: version, values: {} }]
  preflight.mockResolvedValue({ blockers: [], confirmations: [], notes: [], choices: [{ key: 'prices', left: rows, right: rows }] })
  input.choices.prices = { side: 'left', left: [{ id: sourceId, updatedAt: version }], right: [{ id: survivorId, updatedAt: version }] }
  await expect(mergePeopleCommand.execute(input, ctx)).rejects.toMatchObject({ status: 409, body: { code: 'merge_prices_changed' } })
  expect(em.commit).not.toHaveBeenCalled()
  expect(references).not.toHaveBeenCalled()
})
test('participant failure rolls back the transaction and emits no success effects', async () => {
  const { ctx, input, em } = harness()
  participants.mockReturnValue([{ id: 'test', merge: async () => { throw new Error('test failure') } }])
  await expect(mergePeopleCommand.execute(input, ctx)).rejects.toThrow('test failure')
  expect(em.rollback).toHaveBeenCalledTimes(1)
  expect(em.commit).not.toHaveBeenCalled()
  expect(effects).not.toHaveBeenCalled()
})
test('soft deletes source only after participants and commits before effects', async () => {
  const { ctx, input, em, records } = harness()
  const merge = jest.fn(async () => { expect(records[1].entity.deletedAt).toBeFalsy(); return { moved: 1, deduplicated: 0 } })
  participants.mockReturnValue([{ id: 'test', merge }])
  effects.mockImplementation(async () => expect(em.commit).toHaveBeenCalledTimes(1))
  await expect(mergePeopleCommand.execute(input, ctx)).resolves.toMatchObject({ survivorId, sourceId, participantResults: { test: { moved: 1, deduplicated: 0 } } })
  expect(records[1].entity.deletedAt).toBeInstanceOf(Date)
  expect((records[1].profile as { company?: unknown }).company).toBeNull()
  expect(lock).toHaveBeenCalledWith(em, expect.arrayContaining([expect.objectContaining({ entityId: 'customers:customer_entity', recordId: sourceId })]))
})
test('writes one merge snapshot note on the survivor inside the transaction, without leaking values', async () => {
  const { ctx, input, em, records } = harness()
  records[1].entity.primaryEmail = 'old-source@example.com'
  records[0].entity.primaryEmail = 'kept@example.com'
  input.values.primaryEmail = 'kept@example.com'
  previews.mockImplementation(async (_em: unknown, _kind: unknown, loaded: typeof records) => loaded.map((record) => ({
    id: record.entity.id, fields: customerMergeFields(record), fieldLabels: {},
    customFields: record.entity.id === sourceId ? { vip: 'gold' } : { vip: 'silver' },
  })))
  input.customFields = { cf_vip: 'silver' }
  em.persist.mockImplementation(() => expect(em.commit).not.toHaveBeenCalled())
  const result = await mergePeopleCommand.execute(input, ctx)
  const notes = em.create.mock.calls.filter(([entity]) => entity === CustomerComment)
  expect(notes).toHaveLength(1)
  const data = notes[0][1] as { body: string; entity: CustomerEntity; authorUserId: string | null; tenantId: string; organizationId: string }
  expect(data.entity).toBe(records[0].entity)
  expect(data).toMatchObject({ authorUserId: survivorId, tenantId, organizationId })
  expect(data.body).toContain(`customers.merge.note.header ${JSON.stringify({ name: sourceId, id: sourceId })}`)
  expect(data.body).toContain('- customers.merge.fields.primaryEmail: old-source@example.com (customers.merge.note.sideSource)')
  expect(data.body).toContain('- vip: gold (customers.merge.note.sideSource)')
  expect(data.body).not.toContain('kept@example.com')
  expect(em.commit).toHaveBeenCalledTimes(1)
  expect(effects).toHaveBeenCalledWith(expect.objectContaining({ action: 'created', identifiers: { id: noteId, tenantId, organizationId } }))
  const log = await mergePeopleCommand.buildLog!({ input, result, ctx } as Parameters<NonNullable<typeof mergePeopleCommand.buildLog>>[0])
  const leaked = JSON.stringify([log, result, events.mock.calls, effects.mock.calls.map(([call]) => (call as { events?: { buildPayload?: () => unknown } }).events?.buildPayload?.())])
  expect(leaked).not.toContain('old-source@example.com')
  expect(leaked).not.toContain('gold')
})
test('merge snapshot note rolls back with a failing merge transaction', async () => {
  const { ctx, input, em } = harness()
  em.flush.mockImplementation(async () => {
    if (em.create.mock.calls.some(([entity]) => entity === CustomerComment)) throw new Error('flush failure')
  })
  await expect(mergePeopleCommand.execute(input, ctx)).rejects.toThrow('flush failure')
  expect(em.persist).toHaveBeenCalledWith(expect.objectContaining({ id: noteId }))
  expect(em.rollback).toHaveBeenCalledTimes(1)
  expect(em.commit).not.toHaveBeenCalled()
  expect(effects).not.toHaveBeenCalled()
})
test('invalidates survivor child list caches after commit so the merge note and moved records are listed', async () => {
  const { ctx, input, em } = harness()
  invalidate.mockImplementation(async () => expect(em.commit).toHaveBeenCalledTimes(1))
  await mergePeopleCommand.execute(input, ctx)
  const resources = invalidate.mock.calls.map(([, resource]) => resource)
  expect(resources).toEqual(expect.arrayContaining(['customers.comment', 'customers.interaction', 'customers.address']))
  expect(invalidate).toHaveBeenCalledWith(ctx.container, 'customers.comment', { tenantId, organizationId }, tenantId, 'merge')
})
