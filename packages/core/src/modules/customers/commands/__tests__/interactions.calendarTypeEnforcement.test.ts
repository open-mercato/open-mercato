const registeredCommands = new Map<string, { execute: (input: unknown, context: unknown) => Promise<unknown> }>()
jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand: (command: { id: string; execute: (input: unknown, context: unknown) => Promise<unknown> }) => {
    registeredCommands.set(command.id, command)
  },
}))

const resolveScopedCalendarEventTypesMock = jest.fn()
jest.mock('../../lib/calendar/eventTypeResolver', () => ({
  resolveScopedCalendarEventTypes: (...args: unknown[]) => resolveScopedCalendarEventTypesMock(...args),
  resolveCatalogEventType: (catalog: { items: Array<{ key: string }> }, key: string) =>
    catalog.items.find((item) => item.key === key),
}))

const findOneWithDecryptionMock = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

const loadCustomFieldDefinitionIndexMock = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/custom-fields'),
  loadCustomFieldDefinitionIndex: (...args: unknown[]) => loadCustomFieldDefinitionIndexMock(...args),
}))

const loadCustomFieldSnapshotMock = jest.fn()
jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: (...args: unknown[]) => loadCustomFieldSnapshotMock(...args),
}))

const setCustomFieldsIfAnyMock = jest.fn()
jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  setCustomFieldsIfAny: (...args: unknown[]) => setCustomFieldsIfAnyMock(...args),
  emitCrudSideEffects: jest.fn(),
}))

const lockMock = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceRecordGoneIsConflict: jest.fn(),
  enforceCommandOptimisticLockWithGuards: (...args: unknown[]) => lockMock(...args),
}))

jest.mock('../shared', () => ({
  ...jest.requireActual('../shared'),
  ensureOrganizationBelongsToTenant: jest.fn(async () => {}),
  ensureOrganizationScope: jest.fn(),
  ensureTenantScope: jest.fn(),
  requireTimelineParentEntity: jest.fn(async () => ({ id: ENTITY, tenantId: TENANT, organizationId: ORG, kind: 'person' })),
  requireDealInScope: jest.fn(),
  extractUndoPayload: jest.fn(),
  emitQueryIndexUpsertEvents: jest.fn(),
  resolveParentResourceKind: jest.fn(),
}))

jest.mock('../../lib/interactionProjection', () => ({
  recomputeNextInteraction: jest.fn(async () => ({ nextInteractionId: null })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

import { calendarEventTypes } from '../../calendar-event-types'
import { CustomerDictionaryEntry } from '../../data/entities'
import type { InteractionBodyFormat } from '../../data/validators'
import { CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE, LEGACY_ACTIVITY_WRITE } from '../../lib/interactionCompatibility'
import '../interactions'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ENTITY = '33333333-3333-4333-8333-333333333333'
const INTERACTION = '44444444-4444-4444-8444-444444444444'
const NEW_DEAL = '55555555-5555-4555-8555-555555555555'
const ANCESTOR_ORG = '66666666-6666-4666-8666-666666666666'

const note = calendarEventTypes.find((type) => type.key === 'note')!
const noteBehavior = { ...note.behavior, customFieldsetIds: ['note-only'], fields: { ...note.behavior.fields, resources: false } }

function makeContext(ancestorIds: string[] = []) {
  const interaction = {
    id: INTERACTION,
    tenantId: TENANT,
    organizationId: ORG,
    entity: { id: ENTITY },
    interactionType: 'meeting',
    body: null as string | null,
    bodyFormat: null as InteractionBodyFormat | null,
    updatedAt: new Date('2026-09-01T00:00:00.000Z'),
    durationMinutes: 30,
    timezone: 'Europe/Warsaw' as string | null,
    location: 'Office',
    linkedEntities: [{ type: 'resource', id: 'room', label: 'Room' }, { type: 'deal', id: 'deal', label: 'Deal' }],
    participants: null,
    priority: null,
    recurrenceRule: null,
    recurrenceEnd: null,
    allDay: null,
  }
  const em = { fork: jest.fn(() => em), flush: jest.fn(async () => {}), create: jest.fn((_entity: unknown, values: Record<string, unknown>) => ({ ...values, id: INTERACTION })), persist: jest.fn(), getReference: jest.fn((_entity: unknown, id: string) => ({ id })) }
  const context = {
    container: {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'organizationHierarchyService') return { resolveAncestorIds: async () => ancestorIds }
        if (token === 'dataEngine') return { setCustomFields: jest.fn() }
        if (token === 'eventBus') return { emitEvent: async () => {} }
        throw new Error(`Unexpected dependency ${token}`)
      },
    },
    auth: { tenantId: TENANT, orgId: ORG, sub: 'actor' },
    selectedOrganizationId: ORG,
    request: new Request('http://localhost/api/customers/interactions'),
  }
  return { interaction, em, context }
}

beforeEach(() => {
  jest.clearAllMocks()
  findOneWithDecryptionMock.mockReset()
  resolveScopedCalendarEventTypesMock.mockResolvedValue({
    items: [{ key: 'meeting', selectable: true, behavior: calendarEventTypes[0]!.behavior }, { key: 'note', selectable: true, behavior: noteBehavior }],
  })
  loadCustomFieldDefinitionIndexMock.mockImplementation(async (options: { fieldset?: string[] }) =>
    options.fieldset ? new Map() : new Map([['outcome', []]]))
  loadCustomFieldSnapshotMock.mockResolvedValue({ outcome: 'Visited' })
  lockMock.mockResolvedValue(undefined)
})

describe('interaction body format', () => {
  it('persists the Markdown source and its explicit format together', async () => {
    const { em, context } = makeContext()
    const create = registeredCommands.get('customers.interactions.create')!
    const body = 'Follow up\\&#x20;&#x20;'

    await create.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'note', body, bodyFormat: 'markdown' }, context)

    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ body, bodyFormat: 'markdown' }))
  })

  it('keeps the format on title-only edits and unchanged writes from older clients', async () => {
    const { interaction, context } = makeContext()
    const body = 'Follow up&#x20;'
    Object.assign(interaction, { interactionType: 'note', body, bodyFormat: 'markdown' })
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const update = registeredCommands.get('customers.interactions.update')!

    await update.execute({ id: INTERACTION, title: 'New title' }, context)
    expect(interaction).toMatchObject({ body, bodyFormat: 'markdown', title: 'New title' })

    await update.execute({ id: INTERACTION, body }, context)
    expect(interaction).toMatchObject({ body, bodyFormat: 'markdown' })
  })

  it('clears the format when an older client replaces the body or the body is removed', async () => {
    const { interaction, context } = makeContext()
    Object.assign(interaction, { interactionType: 'note', body: 'Follow up&#x20;', bodyFormat: 'markdown' })
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const update = registeredCommands.get('customers.interactions.update')!
    const body = 'Literal &#x20;'

    await update.execute({ id: INTERACTION, body }, context)
    expect(interaction).toMatchObject({ body, bodyFormat: null })

    await update.execute({ id: INTERACTION, body, bodyFormat: 'markdown' }, context)
    expect(interaction).toMatchObject({ body, bodyFormat: 'markdown' })

    await update.execute({ id: INTERACTION, body: null }, context)
    expect(interaction).toMatchObject({ body: null, bodyFormat: null })
  })

  it('preserves text bodyFormat on body edits without an explicit format, while allowing explicit overrides and body clearing', async () => {
    const { interaction, context } = makeContext()
    Object.assign(interaction, {
      interactionType: 'meeting',
      body: 'Agenda\n<div id="marker">m</div>',
      bodyFormat: 'text',
    })
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const update = registeredCommands.get('customers.interactions.update')!

    const edited = 'Edited agenda\n<div id="marker">m</div>'
    await update.execute({ id: INTERACTION, body: edited }, context)
    expect(interaction).toMatchObject({ body: edited, bodyFormat: 'text' })

    await update.execute({ id: INTERACTION, body: 'Now markdown', bodyFormat: 'markdown' }, context)
    expect(interaction).toMatchObject({ body: 'Now markdown', bodyFormat: 'markdown' })

    Object.assign(interaction, { body: edited, bodyFormat: 'text' })
    await update.execute({ id: INTERACTION, body: 'Explicitly cleared', bodyFormat: null }, context)
    expect(interaction).toMatchObject({ body: 'Explicitly cleared', bodyFormat: null })

    Object.assign(interaction, { body: edited, bodyFormat: 'text' })
    await update.execute({ id: INTERACTION, body: null }, context)
    expect(interaction).toMatchObject({ body: null, bodyFormat: null })
  })
})

describe('interaction calendar-type command enforcement', () => {
  it('accepts a custom legacy activity type inherited from an ancestor organization', async () => {
    const { em, context } = makeContext([ANCESTOR_ORG])
    const adapterContext = { ...context, [LEGACY_ACTIVITY_WRITE]: true }
    findOneWithDecryptionMock.mockResolvedValue({ normalizedValue: 'site-visit' })
    resolveScopedCalendarEventTypesMock.mockResolvedValue({
      items: [{ key: 'site-visit', selectable: true, behavior: noteBehavior }],
    })

    await expect(registeredCommands.get('customers.interactions.create')!.execute({
      tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'site-visit',
    }, adapterContext)).resolves.toMatchObject({ interactionId: INTERACTION })
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      em, CustomerDictionaryEntry,
      { tenantId: TENANT, organizationId: { $in: [ORG, ANCESTOR_ORG] }, kind: 'activity_type', normalizedValue: 'site-visit' },
      undefined, expect.objectContaining({ tenantId: TENANT, organizationId: ORG }),
    )
  })

  it.each(['Task', 'unconfigured-activity'])('rejects %s as a new legacy activity type', async (interactionType) => {
    const { em, context } = makeContext()
    const adapterContext = { ...context, [LEGACY_ACTIVITY_WRITE]: true }
    findOneWithDecryptionMock.mockResolvedValue(null)
    resolveScopedCalendarEventTypesMock.mockResolvedValue({
      items: [{ key: interactionType.trim().toLowerCase(), selectable: true, behavior: noteBehavior }],
    })

    await expect(registeredCommands.get('customers.interactions.create')!.execute({
      tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType,
    }, adapterContext)).rejects.toMatchObject({ status: 400, body: { code: 'activity_type_unavailable' } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('requires the task or interaction endpoint to change an activity to a task', async () => {
    const { interaction, em, context } = makeContext()
    const adapterContext = { ...context, [LEGACY_ACTIVITY_WRITE]: true }
    findOneWithDecryptionMock.mockResolvedValue({ ...interaction, source: CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE })
    resolveScopedCalendarEventTypesMock.mockResolvedValue({
      items: [{ key: 'task', selectable: true, behavior: noteBehavior }],
    })

    await expect(registeredCommands.get('customers.interactions.update')!.execute({
      id: INTERACTION, interactionType: 'task',
    }, adapterContext)).rejects.toMatchObject({ status: 400, body: { code: 'activity_type_unavailable' } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each([
    { phoneNumber: '+48221234567' },
    { customValues: { callPhoneNumber: '+48221234567' } },
  ])('rejects phone values outside the selected type fieldsets on create: %j', async (phoneInput) => {
    loadCustomFieldDefinitionIndexMock.mockImplementation(async (options: { fieldset?: string[] }) =>
      options.fieldset ? new Map() : new Map([['callPhoneNumber', []]]))
    const { em, context } = makeContext()
    await expect(registeredCommands.get('customers.interactions.create')!.execute({
      tenantId: TENANT,
      organizationId: ORG,
      entityId: ENTITY,
      interactionType: 'note',
      enforceSelectableType: true,
      ...phoneInput,
    }, context)).rejects.toMatchObject({
      status: 400,
      body: { code: 'activity_type_field_not_applicable', fields: ['cf_callPhoneNumber'] },
    })
    expect(loadCustomFieldDefinitionIndexMock).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT, organizationIds: [ORG], fieldset: ['note-only'],
    }))
    expect(em.persist).not.toHaveBeenCalled()
    expect(setCustomFieldsIfAnyMock).not.toHaveBeenCalled()
  })

  it('reuses a caller transaction without opening or committing a second transaction', async () => {
    const { em, context } = makeContext()
    const transactionalEm = Object.assign(em, {
      isInTransaction: jest.fn(() => true),
      begin: jest.fn(async () => { throw new Error('nested transaction') }),
      commit: jest.fn(async () => { throw new Error('caller owns commit') }),
      rollback: jest.fn(async () => { throw new Error('caller owns rollback') }),
    })
    const beforeTransactionalWrite = jest.fn(async (guardEm: unknown) => {
      expect(guardEm).toBe(transactionalEm)
      expect(transactionalEm.isInTransaction()).toBe(true)
    })
    await registeredCommands.get('customers.interactions.create')!.execute({
      tenantId: TENANT,
      organizationId: ORG,
      entityId: ENTITY,
      interactionType: 'meeting',
    }, { ...context, transactionalEm, beforeTransactionalWrite })
    expect(em.fork).not.toHaveBeenCalled()
    expect(beforeTransactionalWrite).toHaveBeenCalledTimes(1)
    expect(transactionalEm.begin).not.toHaveBeenCalled()
    expect(transactionalEm.commit).not.toHaveBeenCalled()
    expect(transactionalEm.rollback).not.toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('persists the first instant of an all-day civil date across midnight DST', async () => {
    const { em, context } = makeContext()
    await registeredCommands.get('customers.interactions.create')!.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'meeting', date: '2026-09-06', allDay: true, timezone: 'America/Santiago' }, context)
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scheduledAt: new Date('2026-09-06T04:00:00Z'), timezone: 'America/Santiago', allDay: true }))
  })

  it('persists timezone-derived instants on create and update and rejects DST gaps before writing', async () => {
    const { interaction, em, context } = makeContext()
    const create = registeredCommands.get('customers.interactions.create')!
    await create.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'meeting', date: '2026-09-29', time: '09:15', timezone: 'Europe/Warsaw' }, context)
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scheduledAt: new Date('2026-09-29T07:15:00Z'), timezone: 'Europe/Warsaw' }))
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const update = registeredCommands.get('customers.interactions.update')!
    await update.execute({ id: INTERACTION, date: '2026-09-29', time: '09:15', timezone: 'America/New_York' }, context)
    expect(interaction.scheduledAt).toEqual(new Date('2026-09-29T13:15:00Z'))
    await expect(update.execute({ id: INTERACTION, date: '2026-03-29', time: '02:30', timezone: 'Europe/Warsaw' }, context)).rejects.toThrow()
    expect(interaction.scheduledAt).toEqual(new Date('2026-09-29T13:15:00Z'))
  })

  it.each(['meeting', 'call', 'email', 'note', 'event', 'task'])('persists timezone for %s independently of field applicability', async (interactionType) => {
    resolveScopedCalendarEventTypesMock.mockResolvedValue({ items: calendarEventTypes.map((type) => ({ ...type, selectable: true })) })
    const { interaction, em, context } = makeContext()
    await registeredCommands.get('customers.interactions.create')!.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType, timezone: 'America/New_York' }, context)
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ timezone: 'America/New_York' }))
    interaction.interactionType = interactionType
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    await registeredCommands.get('customers.interactions.update')!.execute({ id: INTERACTION, timezone: 'Asia/Tokyo' }, context)
    expect(interaction.timezone).toBe('Asia/Tokyo')
    await registeredCommands.get('customers.interactions.update')!.execute({ id: INTERACTION, title: 'Keep zone' }, context)
    expect(interaction.timezone).toBe('Asia/Tokyo')
    await registeredCommands.get('customers.interactions.update')!.execute({ id: INTERACTION, timezone: null }, context)
    expect(interaction.timezone).toBeNull()
  })

  it.each(['call', 'task'])('accepts legacy %s duration on create and same-type update', async (key) => {
    const type = calendarEventTypes.find((type) => type.key === key)!
    resolveScopedCalendarEventTypesMock.mockResolvedValue({ items: [{ ...type, selectable: true }] })
    const { interaction, context } = makeContext()
    const create = registeredCommands.get('customers.interactions.create')!
    await expect(create.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: key, durationMinutes: 45 }, context)).resolves.toMatchObject({ interactionId: INTERACTION })
    interaction.interactionType = key
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    await registeredCommands.get('customers.interactions.update')!.execute({ id: INTERACTION, durationMinutes: 60 }, context)
    expect(interaction.durationMinutes).toBe(60)
  })

  it('keeps configured hidden task behavior and permits internal task writes', async () => {
    const task = calendarEventTypes.find((type) => type.key === 'task')!
    resolveScopedCalendarEventTypesMock.mockResolvedValue({ items: [{ ...task, selectable: false }] })
    const { interaction, context } = makeContext()
    const create = registeredCommands.get('customers.interactions.create')!
    const input = { tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'task', priority: 90 }
    await expect(create.execute({ ...input, enforceSelectableType: true }, context)).rejects.toMatchObject({ status: 400, body: { code: 'activity_type_unavailable' } })
    await expect(create.execute(input, context)).resolves.toMatchObject({ interactionId: INTERACTION })
    interaction.interactionType = 'task'
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    await registeredCommands.get('customers.interactions.update')!.execute({ id: INTERACTION, priority: 10, enforceSelectableType: true }, context)
    expect(interaction.priority).toBe(10)
  })

  it('keeps custom field writes unrestricted when no fieldsets are configured', async () => {
    const { interaction, context } = makeContext()
    await registeredCommands.get('customers.interactions.create')!.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'meeting', cf_outcome: 'Created' }, context)
    expect(setCustomFieldsIfAnyMock).toHaveBeenCalledWith(expect.objectContaining({ values: { outcome: 'Created' } }))
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    await registeredCommands.get('customers.interactions.update')!.execute({ id: INTERACTION, cf_outcome: 'Updated' }, context)
    expect(setCustomFieldsIfAnyMock).toHaveBeenLastCalledWith(expect.objectContaining({ values: { outcome: 'Updated' } }))
  })

  it.each(['customers.interactions.create', 'customers.interactions.update'])('returns retryable 503 for catalog failures in %s', async (id) => {
    const { interaction, em, context } = makeContext()
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    resolveScopedCalendarEventTypesMock.mockRejectedValueOnce(new Error('database unavailable'))
    await expect(registeredCommands.get(id)!.execute({ id: INTERACTION, tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'meeting' }, context)).rejects.toMatchObject({ status: 503, body: { code: 'activity_type_catalog_unavailable', retryable: true } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects an inapplicable calendar-picker create field before persisting', async () => {
    const { em, context } = makeContext()
    const command = registeredCommands.get('customers.interactions.create')!
    await expect(command.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'note', location: 'Office', enforceSelectableType: true }, context))
      .rejects.toMatchObject({ status: 400, body: { code: 'activity_type_field_not_applicable', fields: ['location'] } })
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('preserves public API compatibility unless the calendar picker requests strict enforcement', async () => {
    resolveScopedCalendarEventTypesMock.mockResolvedValue({ items: [{ key: 'note', selectable: false, behavior: noteBehavior }] })
    const { interaction, em, context } = makeContext()
    const create = registeredCommands.get('customers.interactions.create')!
    await expect(create.execute({ tenantId: TENANT, organizationId: ORG, entityId: ENTITY, interactionType: 'note', location: 'Office' }, context))
      .resolves.toMatchObject({ interactionId: INTERACTION })
    expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ interactionType: 'note', location: 'Office' }))

    interaction.interactionType = 'note'
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const update = registeredCommands.get('customers.interactions.update')!
    await expect(update.execute({ id: INTERACTION, durationMinutes: 45 }, context)).resolves.toBeDefined()
    expect(interaction.durationMinutes).toBe(45)
  })

  it('checks the optimistic lock before exposing discard fields', async () => {
    const { interaction, context } = makeContext()
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    lockMock.mockRejectedValueOnce({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    const command = registeredCommands.get('customers.interactions.update')!
    await expect(command.execute({ id: INTERACTION, interactionType: 'note' }, context))
      .rejects.toMatchObject({ body: { code: 'optimistic_lock_conflict' } })
    expect(resolveScopedCalendarEventTypesMock).not.toHaveBeenCalled()
  })

  it('rejects an unavailable new key but keeps hidden values on a same-type edit', async () => {
    const { interaction, context } = makeContext()
    interaction.interactionType = 'note'
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const command = registeredCommands.get('customers.interactions.update')!
    await expect(command.execute({ id: INTERACTION, interactionType: 'missing', enforceSelectableType: true }, context))
      .rejects.toMatchObject({ status: 400, body: { code: 'activity_type_unavailable' } })
    await command.execute({
      id: INTERACTION,
      title: 'Updated title',
      location: null,
      durationMinutes: null,
      linkedEntities: [{ type: 'deal', id: NEW_DEAL, label: 'New deal' }],
      enforceSelectableType: true,
    }, context)
    expect(interaction).toMatchObject({
      interactionType: 'note', location: 'Office', durationMinutes: 30,
      linkedEntities: [{ type: 'deal', id: NEW_DEAL, label: 'New deal' }, { type: 'resource', id: 'room', label: 'Room' }],
    })
    expect(loadCustomFieldSnapshotMock).not.toHaveBeenCalled()
    expect(setCustomFieldsIfAnyMock).not.toHaveBeenCalled()
  })

  it('requires confirmation, then atomically clears only inapplicable values', async () => {
    const { interaction, em, context } = makeContext()
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const command = registeredCommands.get('customers.interactions.update')!
    await expect(command.execute({ id: INTERACTION, interactionType: 'note', enforceSelectableType: true }, context))
      .rejects.toMatchObject({
        status: 409,
        body: { code: 'calendar_type_change_confirmation_required', fields: ['durationMinutes', 'location', 'linkedEntities', 'cf_outcome'] },
      })
    expect(em.flush).not.toHaveBeenCalled()
    await command.execute({ id: INTERACTION, interactionType: 'note', enforceSelectableType: true, confirmDiscardInapplicableValues: true }, context)
    expect(interaction).toMatchObject({
      interactionType: 'note', durationMinutes: null, location: null,
      linkedEntities: [{ type: 'deal', id: 'deal', label: 'Deal' }],
    })
    expect(setCustomFieldsIfAnyMock).toHaveBeenCalledWith(expect.objectContaining({ values: { outcome: null } }))
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('asks before clearing stored values the calendar editor sends as explicit nulls on a type change (#7165)', async () => {
    const { interaction, em, context } = makeContext()
    interaction.linkedEntities = [{ type: 'deal', id: 'deal', label: 'Deal' }]
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    loadCustomFieldSnapshotMock.mockResolvedValue({})
    const command = registeredCommands.get('customers.interactions.update')!
    const editorPayload = {
      id: INTERACTION,
      interactionType: 'note',
      location: null,
      durationMinutes: null,
      allDay: null,
      recurrenceRule: null,
      recurrenceEnd: null,
      participants: null,
      enforceSelectableType: true,
    }
    await expect(command.execute(editorPayload, context)).rejects.toMatchObject({
      status: 409,
      body: { code: 'calendar_type_change_confirmation_required', fields: ['durationMinutes', 'location'] },
    })
    expect(em.flush).not.toHaveBeenCalled()
    expect(interaction).toMatchObject({ interactionType: 'meeting', durationMinutes: 30, location: 'Office' })
    await command.execute({ ...editorPayload, confirmDiscardInapplicableValues: true }, context)
    expect(interaction).toMatchObject({ interactionType: 'note', durationMinutes: null, location: null })
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('lets a legacy caller change type without a confirmation round trip and clears nothing it did not send', async () => {
    const { interaction, em, context } = makeContext()
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const command = registeredCommands.get('customers.interactions.update')!
    await expect(command.execute({ id: INTERACTION, interactionType: 'note' }, context)).resolves.toBeDefined()
    expect(interaction).toMatchObject({
      interactionType: 'note', durationMinutes: 30, location: 'Office', timezone: 'Europe/Warsaw',
      linkedEntities: [{ type: 'resource', id: 'room', label: 'Room' }, { type: 'deal', id: 'deal', label: 'Deal' }],
    })
    expect(setCustomFieldsIfAnyMock).not.toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it('lets the schedule dialog switch a Task that has a priority to a type without one', async () => {
    const task = calendarEventTypes.find((type) => type.key === 'task')!
    resolveScopedCalendarEventTypesMock.mockResolvedValue({
      items: [
        { ...task, selectable: true },
        ...calendarEventTypes.filter((type) => type.key !== 'task').map((type) => ({ ...type, selectable: true })),
      ],
    })
    for (const nextType of ['meeting', 'call', 'email', 'note']) {
      const { interaction, context } = makeContext()
      interaction.interactionType = 'task'
      interaction.priority = 90
      interaction.durationMinutes = null
      interaction.location = null
      interaction.linkedEntities = []
      findOneWithDecryptionMock.mockResolvedValue(interaction)
      // The dialog omits `priority` for every type that cannot hold one, so the
      // stored value must not turn the switch into a 409 it cannot answer. It
      // stays stored, exactly as before the catalog existed.
      await expect(registeredCommands.get('customers.interactions.update')!
        .execute({ id: INTERACTION, interactionType: nextType }, context)).resolves.toBeDefined()
      expect(interaction.interactionType).toBe(nextType)
      expect(interaction.priority).toBe(90)
    }
  })

  it('keeps a legacy same-type edit unnarrowed: explicit clears of hidden core fields apply', async () => {
    resolveScopedCalendarEventTypesMock.mockResolvedValue({ items: [{ key: 'note', selectable: true, behavior: noteBehavior }] })
    const { interaction, context } = makeContext()
    interaction.interactionType = 'note'
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const command = registeredCommands.get('customers.interactions.update')!
    await command.execute({ id: INTERACTION, durationMinutes: null, location: null }, context)
    expect(interaction).toMatchObject({ durationMinutes: null, location: null })
  })

  it('keeps a legacy same-type edit unnarrowed: custom fields outside the fieldsets still persist', async () => {
    resolveScopedCalendarEventTypesMock.mockResolvedValue({ items: [{ key: 'note', selectable: true, behavior: noteBehavior }] })
    loadCustomFieldDefinitionIndexMock.mockImplementation(async (options: { fieldset?: string[] }) =>
      options.fieldset ? new Map() : new Map([['outcome', []]]))
    const { interaction, context } = makeContext()
    interaction.interactionType = 'note'
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const command = registeredCommands.get('customers.interactions.update')!
    await command.execute({ id: INTERACTION, cf_outcome: 'Legacy write' }, context)
    expect(setCustomFieldsIfAnyMock).toHaveBeenLastCalledWith(expect.objectContaining({ values: { outcome: 'Legacy write' } }))
    setCustomFieldsIfAnyMock.mockClear()
    await expect(command.execute({ id: INTERACTION, cf_outcome: 'Strict write', enforceSelectableType: true }, context))
      .rejects.toMatchObject({ status: 400, body: { code: 'activity_type_field_not_applicable', fields: ['cf_outcome'] } })
    expect(setCustomFieldsIfAnyMock).not.toHaveBeenCalled()
  })

  it('rolls back a confirmed switch when custom-field clearing fails', async () => {
    const { interaction, em, context } = makeContext()
    findOneWithDecryptionMock.mockResolvedValue(interaction)
    const transactionalEm = em as typeof em & {
      begin: jest.Mock
      commit: jest.Mock
      rollback: jest.Mock
    }
    transactionalEm.begin = jest.fn(async () => {})
    transactionalEm.commit = jest.fn(async () => {})
    transactionalEm.rollback = jest.fn(async () => {})
    setCustomFieldsIfAnyMock.mockRejectedValueOnce(new Error('custom write failed'))
    const command = registeredCommands.get('customers.interactions.update')!
    await expect(command.execute({ id: INTERACTION, interactionType: 'note', confirmDiscardInapplicableValues: true }, context))
      .rejects.toThrow('custom write failed')
    expect(transactionalEm.rollback).toHaveBeenCalledTimes(1)
    expect(transactionalEm.commit).not.toHaveBeenCalled()
  })
})
