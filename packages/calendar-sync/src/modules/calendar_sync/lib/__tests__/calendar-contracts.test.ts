import { randomUUID } from 'node:crypto'
import { getAllOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { CalendarEventLink, CalendarSyncSettings } from '../../data/entities'
import { sanitizeExternalHttpUrl } from '../external-url'
import { createRuntimeInteractionReader, createRuntimeEventEmitter } from '../runtime-deps'
import { resolveCustomerLinks } from '../person-links'
import '../../di'

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }

it('uses the organization and primary interaction keys from the mutation guard', async () => {
  const now = new Date()
  const findOne = jest.fn(async () => ({ intentUpdatedAt: now, updatedAt: now }))
  const readers = getAllOptimisticLockReaders()
  const settings = { ...scope, resourceId: scope.organizationId, resourceKind: 'calendar_sync.settings' }
  const link = { ...scope, resourceId: randomUUID(), resourceKind: 'calendar_sync.event_link' }
  expect(await readers[settings.resourceKind]({ findOne } as never, settings)).toBe(now.toISOString())
  expect(findOne).toHaveBeenCalledWith(CalendarSyncSettings, { ...scope, deletedAt: null }, expect.anything())
  expect(await readers[settings.resourceKind]({ findOne } as never, { ...settings, resourceId: randomUUID() })).toBeNull()
  expect(await readers[link.resourceKind]({ findOne } as never, link)).toBe(now.toISOString())
  expect(findOne).toHaveBeenCalledWith(CalendarEventLink,
    expect.objectContaining({ ...scope, interactionId: link.resourceId, isPrimary: true }), expect.anything())
})

it('passes only absolute HTTP URLs to calendar detail and connection links', () => {
  for (const url of ['javascript:void(0)', 'data:text/plain,calendar', 'about:blank', '/relative', null]) {
    expect(sanitizeExternalHttpUrl(url)).toBeNull()
  }
  expect(sanitizeExternalHttpUrl(' https://example.test/meeting ')).toBe('https://example.test/meeting')
})

it('keeps company links typed and carries custom values from the CRM reader in the active transaction', async () => {
  const company = { id: randomUUID(), type: 'company', label: 'Customer' }
  const interactionId = randomUUID()
  const em = {} as never
  const access = {
    resolveCustomerLinks: jest.fn(async () => [company]),
    readSyncSnapshot: jest.fn(async () => ({ id: interactionId, updatedAt: new Date(), customValues: { field: 'edited' } })),
  }
  const reader = createRuntimeInteractionReader({ resolve: jest.fn().mockReturnValue(access) }, em)
  expect(await resolveCustomerLinks(reader, scope.tenantId, scope.organizationId, [company.id])).toEqual([company])
  const row = await reader.findById({ ...scope, interactionId, em })
  expect(access.readSyncSnapshot).toHaveBeenCalledWith({ ...scope, interactionId, em })
  expect(reader.toStoredSyncedFields({ ...row })).toMatchObject({ customValues: { field: 'edited' } })
  const disconnected = createRuntimeInteractionReader({ resolve: jest.fn() }, em)
  await expect(disconnected.findById({ ...scope, interactionId, em })).rejects.toThrow('reader unavailable')
})

it('sends durable events using organization routing', async () => {
  const emit = jest.fn()
  await createRuntimeEventEmitter({ resolve: jest.fn().mockReturnValue({ emit }) }).emit('calendar_sync.connection.failed', scope)
  expect(emit).toHaveBeenCalledWith('calendar_sync.connection.failed', scope, { ...scope, persistent: true })
})
