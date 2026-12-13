import { randomUUID } from 'node:crypto'
import { createEventBus } from '@open-mercato/events/bus'
import processEvent from '@open-mercato/events/modules/events/workers/events.worker'
import reindexOnUpdate, { metadata as updateMetadata } from '../../subscribers/reindex'
import reindexOnDelete from '../../subscribers/reindex-on-delete'

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const payload = {
  entityType: 'dictionaries:dictionary_entry',
  entityId: randomUUID(),
  ...scope,
}

describe.each([reindexOnUpdate, reindexOnDelete])('translation reindex subscriber', (handle) => {
  it('skips the compound identity used for custom-field label translations', async () => {
    const resolve = jest.fn()

    await handle({ entityType: 'entities:custom_field_def', entityId: 'user:example:status' }, { resolve })

    expect(resolve).not.toHaveBeenCalled()
  })

  it('emits scoped reindex events for persisted records', async () => {
    const emitEvent = jest.fn().mockResolvedValue(undefined)
    const resolve = jest.fn().mockReturnValue({ emitEvent })
    await handle(payload, { resolve, eventScope: scope })

    expect(emitEvent).toHaveBeenCalledWith('query_index.upsert_one', {
      entityType: payload.entityType,
      recordId: payload.entityId,
      ...scope,
      translationRefresh: true,
    }, { ...scope, rethrowHandlerErrors: true })
  })

  it('refuses payload-only scope', async () => {
    const resolve = jest.fn()
    await expect(handle(payload, { resolve })).rejects.toThrow('matching trusted tenant and organization scope')
    expect(resolve).not.toHaveBeenCalled()
  })
})

it('lets the events worker retry a failed projection from the same translation event', async () => {
  const resolve = jest.fn()
  const bus = createEventBus({ resolve })
  resolve.mockReturnValue(bus)
  bus.registerModuleSubscribers([{ ...updateMetadata, handler: reindexOnUpdate }])
  const project = jest.fn().mockRejectedValueOnce(new Error('projection temporarily unavailable'))
  bus.on('query_index.upsert_one', project)

  const job = {
    id: 'translation-update',
    payload: { event: updateMetadata.event, payload, options: scope },
    createdAt: new Date().toISOString(),
  }
  const ctx = { jobId: job.id, attemptNumber: 1, queueName: 'events', resolve }

  await expect(processEvent(job, ctx)).rejects.toThrow(updateMetadata.id)
  await expect(processEvent(job, { ...ctx, attemptNumber: 2 })).resolves.toBeUndefined()
  expect(project).toHaveBeenCalledTimes(2)
  expect(project).toHaveBeenLastCalledWith(
    expect.objectContaining({ recordId: payload.entityId }),
    expect.objectContaining({ eventScope: scope }),
  )
})
