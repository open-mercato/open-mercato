import reauth, { metadata as reauthMeta } from '../../subscribers/channel-requires-reauth'
import { metadata as deletedMeta } from '../../subscribers/channel-deleted'
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createCustomerPersonEmailMatcher } from '@open-mercato/core/modules/customers/lib/personEmailMatcher'
import { attendeeLookupCandidates } from '../content-hash'
import { createEventBus } from '@open-mercato/events'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { registerEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import promote from '../../workers/promote'
import { createRuntimeApplyDeps } from '../runtime-deps'
import { CalendarChannelSetup, CalendarConnection, CalendarEventLink } from '../../data/entities'
import interactionOutbound, { metadata as interaction } from '../../subscribers/interaction-outbound'
import personChanged, { metadata as person } from '../../subscribers/person-changed'
import horizonRoll from '../../workers/horizon-roll'
import pollTick from '../../workers/poll-tick'
import statusCleanup from '../../workers/status-cleanup'
import { handleInteractionRestored } from '../demotion'
import { findActiveCalendarOwnerIds } from '../channel-reader'
import { recoverInterruptedOperations } from '../recovery'
import { enqueueInboundSync, enqueueLifecycleReconcile, enqueuePromote } from '../queues'

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: jest.fn(),
}))
jest.mock('../recovery', () => ({ recoverInterruptedOperations: jest.fn() }))
jest.mock('../queues', () => ({
  CALENDAR_SYNC_QUEUES: {},
  enqueueInboundSync: jest.fn(),
  enqueuePromote: jest.fn(),
  enqueueLifecycleReconcile: jest.fn(),
}))
jest.mock('../channel-reader', () => ({
  readChannelsByIds: async () => new Map(),
  findActiveCalendarOwnerIds: jest.fn(async (_em: unknown, userIds: Iterable<string | null | undefined>) =>
    new Set(Array.from(userIds).filter((id): id is string => typeof id === 'string' && id.length > 0)),
  ),
}))
jest.mock('../lifecycle', () => ({
  deriveDesiredConnectionState: (_channel: unknown, _conn: unknown, options?: { ownerActive?: boolean }) =>
    options?.ownerActive === false ? { status: 'paused', pausedReason: 'disconnect', lastError: null } : { status: 'active' },
  isSetupAttemptEligible: () => true,
}))
jest.mock('../demotion', () => ({ handleInteractionRestored: jest.fn() }))
jest.mock('../runtime-deps', () => ({
  createRuntimeApplyDeps: jest.fn(),
  createRuntimeDemotionDeps: (_ctx: unknown, em: EntityManager) => ({ em, interactions: { findById: async () => null } }),
}))

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const foreign = { tenantId: randomUUID(), organizationId: randomUUID() }
const otherOrg = { ...scope, organizationId: randomUUID() }
const job = { payload: { ...scope, _jobOrigin: 'scheduler' } } as never

beforeEach(() => jest.clearAllMocks())

it.each([pollTick, horizonRoll, statusCleanup])('refuses incomplete scope before reading data', async handler => {
  const resolve = jest.fn()
  await expect(handler({ payload: { tenantId: scope.tenantId, _jobOrigin: 'scheduler' } } as never, { resolve } as never)).rejects.toThrow()
  expect(resolve).not.toHaveBeenCalled()
})

it.each([pollTick, horizonRoll])('pages scheduled reads within one tenant and organization', async handler => {
  const rows = [...Array.from({ length: 101 }, () => scope), otherOrg, foreign].map((owner, index) => ({
    ...owner, id: String(index).padStart(3, '0'), channelId: randomUUID(), status: 'active',
  }))
  const find = jest.fn(async (entity, where, options) => {
    expect(where.tenantId).toBe(scope.tenantId)
    expect(where.organizationId ?? where.$or[0].organizationId).toBe(scope.organizationId)
    expect(options.limit).toBe(100)
    if (entity === CalendarEventLink) return []
    const key = entity === CalendarChannelSetup ? 'channelId' : 'id'
    const after = where[key]?.$gt ?? ''
    return rows.filter(row => row.tenantId === where.tenantId &&
      row.organizationId === (where.organizationId ?? where.$or[0].organizationId) && row[key] > after)
      .sort((left, right) => left[key].localeCompare(right[key])).slice(0, options.limit)
  })
  const em = { fork: () => ({ find }) }
  if (handler === pollTick) jest.mocked(recoverInterruptedOperations).mockRejectedValueOnce(new Error('Recovery unavailable'))
  await handler(job, { resolve: () => em } as never)
  if (handler === pollTick) {
    expect(recoverInterruptedOperations).toHaveBeenCalledWith(
      expect.objectContaining({ em: { find } }), scope.tenantId, scope.organizationId,
    )
  }
  expect(enqueueInboundSync).toHaveBeenCalledTimes(101)
  for (const row of rows.slice(101)) {
    expect(enqueueInboundSync).not.toHaveBeenCalledWith(expect.objectContaining({ connectionId: row.id }))
    expect(enqueueLifecycleReconcile).not.toHaveBeenCalledWith(expect.objectContaining({ channelId: row.channelId }))
  }
  expect(enqueueLifecycleReconcile).toHaveBeenCalledTimes(handler === pollTick ? 101 : 0)
  expect(find).toHaveBeenCalledWith(CalendarConnection, expect.objectContaining({ id: { $gt: '099' } }), expect.anything())
})

it('binds both owner fields for cleanup and orphan detection', async () => {
  const execute = jest.fn()
  const em = { fork: () => ({ getConnection: () => ({ execute }) }) }
  await statusCleanup(job, { resolve: () => em } as never)
  const [sql, bindings] = execute.mock.calls[0]
  expect(sql).toContain('s.tenant_id = ? and s.organization_id = ?')
  expect(sql).toContain('l.tenant_id = s.tenant_id')
  expect(sql).toContain('l.organization_id = s.organization_id')
  expect(bindings).toEqual([scope.tenantId, scope.organizationId])
})

it('restores on undo-created but ignores other wildcard events through queued bus delivery', async () => {
  const fork = jest.fn()
  const bus = createEventBus({ resolve: <T,>() => ({ fork }) as T })
  bus.on(interaction.event, interactionOutbound as never, interaction)
  bus.on(person.event, personChanged as never, person)
  const payload = { ...scope, id: randomUUID(), primaryEmail: 'person@example.com' }
  for (const event of ['customers.interaction.deleted', 'customers.person.deleted', 'customers.interaction.created']) {
    const results = await bus.dispatchQueued!(event, payload)
    expect(results).toHaveLength(1)
    expect(results[0].error).toBeUndefined()
  }
  expect(fork).toHaveBeenCalledTimes(1)
  expect(handleInteractionRestored).toHaveBeenCalledWith(expect.anything(), { ...scope, interactionId: payload.id })
})

it.each(['customers.person.created', 'customers.person.updated'])('looks up the email for %s before promoting', async event => {
  const personId = randomUUID()
  const find = jest.fn(async () => [{ id: personId, primaryEmail: 'Person@Example.com' }])
  const matcher = createCustomerPersonEmailMatcher({ find } as unknown as EntityManager)
  const execute = jest.fn(async () => [{ ical_uid: 'meeting', instance_key: '', placement: 'external' }])
  const em = { fork: () => ({ getConnection: () => ({ execute }) }) }
  const bus = createEventBus({
    resolve: <T,>(name: string) => (name === 'customerPersonEmailMatcher' ? matcher : name === 'em' ? em : undefined) as T,
  })
  bus.on(person.event, personChanged as never, person)
  const results = await bus.dispatchQueued!(event, { ...scope, id: personId, entityId: personId })
  expect(results).toHaveLength(1)
  expect(results[0].error).toBeUndefined()
  expect(find).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    ...scope, id: { $in: [personId] },
  }), expect.anything())
  expect(execute).toHaveBeenCalledWith(expect.any(String), [
    scope.tenantId, scope.organizationId, ...attendeeLookupCandidates('person@example.com'),
  ])
  expect(enqueuePromote).toHaveBeenCalledWith({
    ...scope, meetingKey: 'meeting:', icalUid: 'meeting', instanceKey: '', entityId: personId, trigger: 'person_created',
  })
})

it('matches attendees only after decrypting the promoted event in the job scope', async () => {
  const previous = process.env.TENANT_DATA_ENCRYPTION
  process.env.TENANT_DATA_ENCRYPTION = 'true'
  try {
    const entityId = 'calendar_sync:calendar_external_event'
    registerEntityIds({ calendar_sync: { calendar_external_event: entityId } })
    const decryptEntityPayload = jest.fn(async () => ({ attendees: [{ email: 'person@example.com' }] }))
    jest.mocked(resolveTenantEncryptionService).mockReturnValue({ isEnabled: () => true, decryptEntityPayload } as never)
    const matchPeopleByEmails = jest.fn(async () => new Map())
    jest.mocked(createRuntimeApplyDeps).mockReturnValue({ personMatcher: { matchPeopleByEmails } } as never)
    const link = { id: randomUUID(), placement: 'external', connection: { status: 'active', shareEventDetails: true } }
    const event = {
      ...scope,
      attendees: 'enc:opaque',
      __meta: { className: 'CalendarExternalEvent', tableName: 'calendar_sync_external_events', properties: {} },
    }
    const findOne = jest.fn(async () => event)
    const em = { fork: () => ({ find: async () => [link], findOne }) }
    await promote({ payload: { ...scope, meetingKey: 'uid:' } } as never, { resolve: () => em } as never)
    expect(findOne).toHaveBeenCalledWith(expect.anything(), { ...scope, link: link.id, deletedAt: null }, undefined)
    expect(decryptEntityPayload).toHaveBeenCalledWith(entityId, expect.anything(), scope.tenantId, scope.organizationId, expect.anything())
    expect(matchPeopleByEmails).toHaveBeenCalledWith({ ...scope, emails: ['person@example.com'] })
  } finally {
    if (previous === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previous
  }
})

it.each([true, false])('keeps timed promotion keys intact with split fields %s', async split => {
  const icalUid = 'provider:calendar:meeting'
  const instanceKey = '2026-12-26T14:30:00Z'
  const meetingKey = icalUid + ':' + instanceKey
  const find = jest.fn(async () => [])
  const payload = { ...scope, meetingKey, ...(split ? { icalUid, instanceKey } : {}) }
  await promote({ payload } as never, { resolve: () => ({ fork: () => ({ find }) }) } as never)
  expect(find).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ...scope, icalUid, instanceKey }), expect.anything())
})

it('reconciles both reauthorization and channel deletion using distinct durable subscriptions', async () => {
  expect(reauthMeta).toMatchObject({ event: 'communication_channels.channel.requires_reauth', persistent: true })
  expect(deletedMeta.event).toBe('communication_channels.channel.deleted')
  const payload = { ...scope, channelId: randomUUID() }
  await reauth(payload)
  expect(enqueueLifecycleReconcile).toHaveBeenCalledWith(payload)
})

it('skips deactivated owners in poll-tick (enqueuing lifecycle reconcile instead of inbound sync) and horizon-roll (#13938)', async () => {
  const activeUserId = randomUUID()
  const deactivatedUserId = randomUUID()
  const activeConn = { ...scope, id: 'conn-1', channelId: randomUUID(), userId: activeUserId, status: 'active' }
  const deactivatedConn = { ...scope, id: 'conn-2', channelId: randomUUID(), userId: deactivatedUserId, status: 'active' }
  jest.mocked(findActiveCalendarOwnerIds).mockResolvedValue(new Set([activeUserId]))

  const find = jest.fn(async (entity) => {
    if (entity === CalendarConnection) return [activeConn, deactivatedConn]
    return []
  })
  const em = { fork: () => ({ find }) }

  await pollTick(job, { resolve: () => em } as never)
  expect(enqueueInboundSync).toHaveBeenCalledTimes(1)
  expect(enqueueInboundSync).toHaveBeenCalledWith({ connectionId: activeConn.id, tenantId: scope.tenantId })
  expect(enqueueLifecycleReconcile).toHaveBeenCalledWith({ channelId: deactivatedConn.channelId, tenantId: scope.tenantId })

  jest.mocked(enqueueInboundSync).mockClear()
  jest.mocked(enqueueLifecycleReconcile).mockClear()

  await horizonRoll(job, { resolve: () => em } as never)
  expect(enqueueInboundSync).toHaveBeenCalledTimes(1)
  expect(enqueueInboundSync).toHaveBeenCalledWith({ connectionId: activeConn.id, tenantId: scope.tenantId })
})
