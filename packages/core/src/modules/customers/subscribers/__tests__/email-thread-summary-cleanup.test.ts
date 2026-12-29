import type { SubscriberContext } from '@open-mercato/events'
import handleInteractionDeleted, {
  metadata as interactionCleanupMetadata,
} from '../email-thread-summary-interaction-cleanup'
import handlePersonDeleted, { metadata as personCleanupMetadata } from '../email-thread-summary-person-cleanup'
import { createFakeDatabase } from '../../lib/__tests__/emailThreadSummaryKysely'

const tenantId = '00000000-0000-4000-8000-000000000001'
const organizationId = '00000000-0000-4000-8000-000000000002'
const entityId = '00000000-0000-4000-8000-000000000020'
const profileId = '00000000-0000-4000-8000-000000000021'
const interactionId = '00000000-0000-4000-8000-000000000030'
const SUMMARY_ENTITY_TYPE = 'customers:customer_email_thread_summary'

const DELETE_SQL =
  'delete from "customer_email_thread_summaries" where "tenant_id" = $1 and "organization_id" = $2 and "entity_id" = $3'

function buildContext(
  options: {
    deletedRows?: number
    indexedOrganizations?: string[]
    eventScope?: SubscriberContext['eventScope']
  } = {},
) {
  const { em, queries } = createFakeDatabase((query) =>
    query.sql.startsWith('delete')
      ? { numAffectedRows: BigInt(options.deletedRows ?? 1) }
      : { rows: (options.indexedOrganizations ?? []).map((id) => ({ organization_id: id })) },
  )
  const emitEvent = jest.fn(async () => undefined)
  const resolve = jest.fn((name: string) => {
    if (name === 'em') return em
    if (name === 'eventBus') return { emitEvent }
    throw new Error(`[internal] ${name} is not registered`)
  })
  const ctx: SubscriberContext = {
    resolve: resolve as unknown as SubscriberContext['resolve'],
    eventScope: options.eventScope,
  }
  const deletes = () => queries.filter((query) => query.sql.startsWith('delete'))
  return { ctx, resolve, emitEvent, queries, deletes }
}

describe('email thread summary cleanup subscribers: metadata', () => {
  it('listens to the interaction delete event persistently', () => {
    expect(interactionCleanupMetadata).toEqual({
      event: 'customers.interaction.deleted',
      persistent: true,
      id: 'customers:email-thread-summary-interaction-cleanup',
    })
  })

  it('listens to the person delete event persistently', () => {
    expect(personCleanupMetadata).toEqual({
      event: 'customers.person.deleted',
      persistent: true,
      id: 'customers:email-thread-summary-person-cleanup',
    })
  })

  it('gives each subscriber its own id', () => {
    expect(interactionCleanupMetadata.id).not.toBe(personCleanupMetadata.id)
  })
})

describe('customers.interaction.deleted → email thread summary cleanup', () => {
  const payload = { id: interactionId, entityId, tenantId, organizationId }

  it('drops the person\'s summaries when an email interaction is deleted', async () => {
    const { ctx, deletes } = buildContext()

    await handleInteractionDeleted({ ...payload, interactionType: 'email' }, ctx)

    expect(deletes()).toHaveLength(1)
    expect(deletes()[0].sql).toBe(DELETE_SQL)
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it.each([
    ['is absent', {}],
    ['is null', { interactionType: null }],
  ])('treats a payload whose interaction type %s as possibly an email', async (_label, typeFields) => {
    const { ctx, deletes } = buildContext()
    await handleInteractionDeleted({ ...payload, ...typeFields }, ctx)
    expect(deletes()).toHaveLength(1)
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it.each(['call', 'meeting', 'task', 'note', 'sms'])('ignores a deleted %s', async (interactionType) => {
    const { ctx, resolve, queries } = buildContext()
    await handleInteractionDeleted({ ...payload, interactionType }, ctx)
    expect(resolve).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
  })

  it('keys the delete on the record id, never on the interaction id', async () => {
    const { ctx, deletes } = buildContext()
    await handleInteractionDeleted({ ...payload, interactionType: 'email' }, ctx)
    expect(deletes()[0].parameters).not.toContain(interactionId)
  })

  it('takes the scope from the trusted event scope before the payload', async () => {
    const { ctx, deletes } = buildContext({ eventScope: { tenantId, organizationId } })
    await handleInteractionDeleted(
      { entityId, interactionType: 'email', tenantId: 'payload-tenant', organizationId: 'payload-organization' },
      ctx,
    )
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it('falls back to the payload scope when the event carries none', async () => {
    const { ctx, deletes } = buildContext({ eventScope: undefined })
    await handleInteractionDeleted({ ...payload, interactionType: 'email' }, ctx)
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it('falls back to the payload organization for a tenant-wide event scope', async () => {
    const { ctx, deletes } = buildContext({ eventScope: { tenantId } })
    await handleInteractionDeleted(
      { entityId, interactionType: 'email', tenantId: 'payload-tenant', organizationId },
      ctx,
    )
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it.each([
    ['no tenant', { entityId, organizationId }],
    ['no organization', { entityId, tenantId }],
    ['no record id', { tenantId, organizationId }],
    ['no scope at all', { entityId }],
  ])('does nothing for a payload with %s', async (_label, scopedPayload) => {
    const { ctx, resolve, queries } = buildContext()
    await handleInteractionDeleted({ ...scopedPayload, interactionType: 'email' }, ctx)
    expect(resolve).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
  })

  it('purges the query index of the organization once rows were removed', async () => {
    const { ctx, emitEvent } = buildContext({ deletedRows: 2, indexedOrganizations: [organizationId] })

    await handleInteractionDeleted({ ...payload, interactionType: 'email' }, ctx)

    expect(emitEvent).toHaveBeenCalledTimes(1)
    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.purge',
      { entityType: SUMMARY_ENTITY_TYPE, tenantId, organizationId },
      { persistent: true, tenantId, organizationId },
    )
  })

  it('emits no index purge when the index holds no summary doc', async () => {
    const { ctx, emitEvent } = buildContext({ deletedRows: 2, indexedOrganizations: [] })
    await handleInteractionDeleted({ ...payload, interactionType: 'email' }, ctx)
    expect(emitEvent).not.toHaveBeenCalled()
  })

  it('is idempotent: a second delivery finds nothing and emits nothing', async () => {
    const { ctx, emitEvent, queries } = buildContext({ deletedRows: 0, indexedOrganizations: [organizationId] })
    await expect(
      handleInteractionDeleted({ ...payload, interactionType: 'email' }, ctx),
    ).resolves.toBeUndefined()
    expect(queries).toHaveLength(1)
    expect(emitEvent).not.toHaveBeenCalled()
  })
})

describe('customers.person.deleted → email thread summary cleanup', () => {
  const payload = { id: profileId, entityId, tenantId, organizationId }

  it('deletes by the entity id, not by the profile id the event carries in `id`', async () => {
    const { ctx, deletes } = buildContext()

    await handlePersonDeleted(payload, ctx)

    expect(deletes()).toHaveLength(1)
    expect(deletes()[0].sql).toBe(DELETE_SQL)
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
    expect(deletes()[0].parameters).not.toContain(profileId)
  })

  it('does nothing when the payload carries only the profile id', async () => {
    const { ctx, resolve, queries } = buildContext()
    await handlePersonDeleted({ id: profileId, tenantId, organizationId }, ctx)
    expect(resolve).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
  })

  it('takes the scope from the trusted event scope before the payload', async () => {
    const { ctx, deletes } = buildContext({ eventScope: { tenantId, organizationId } })
    await handlePersonDeleted(
      { id: profileId, entityId, tenantId: 'payload-tenant', organizationId: 'payload-organization' },
      ctx,
    )
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it('falls back to the payload scope when the event carries none', async () => {
    const { ctx, deletes } = buildContext()
    await handlePersonDeleted(payload, ctx)
    expect(deletes()[0].parameters).toEqual([tenantId, organizationId, entityId])
  })

  it.each([
    ['no tenant', { id: profileId, entityId, organizationId }],
    ['no organization', { id: profileId, entityId, tenantId }],
  ])('does nothing for a payload with %s', async (_label, scopedPayload) => {
    const { ctx, resolve, queries } = buildContext()
    await handlePersonDeleted(scopedPayload, ctx)
    expect(resolve).not.toHaveBeenCalled()
    expect(queries).toHaveLength(0)
  })

  it('purges the query index of the organization once rows were removed', async () => {
    const { ctx, emitEvent } = buildContext({ deletedRows: 4, indexedOrganizations: [organizationId] })
    await handlePersonDeleted(payload, ctx)
    expect(emitEvent).toHaveBeenCalledWith(
      'query_index.purge',
      { entityType: SUMMARY_ENTITY_TYPE, tenantId, organizationId },
      { persistent: true, tenantId, organizationId },
    )
  })
})
