/** @jest-environment node */

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { MessageChannelInboxState } from '../../data/entities'
import { buildChannelInboxPredicate } from '../../../communication_channels/lib/channel-inbox-predicate'
import {
  clearChannelInboxStatesForThreads,
  ensureChannelInboxRecipient,
  isChannelInboxRecipientEligible,
  pruneIneligibleChannelInboxStatesForTenant,
} from '../channelInboxRecipient'
import type { MessagesParticipantScopeDatabase } from '../participantScope'

const canUseChannelThreadFallbackMock = jest.fn()
const findOneWithDecryptionMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...args),
}))

jest.mock('../routeHelpers', () => ({
  canUseChannelThreadFallback: (...args: unknown[]) => canUseChannelThreadFallbackMock(...args),
}))

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222' as string | null,
  userId: '33333333-3333-4333-8333-333333333333',
}
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444'

type Harness = ReturnType<typeof makeHarness>

function makeHarness(options: { eligible: boolean; flushError?: Error; existingAfter?: unknown }) {
  const recorded: CompiledQuery[] = []
  const db = new Kysely<MessagesParticipantScopeDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
    },
  })
  jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (query) => {
    recorded.push(query)
    return { rows: options.eligible ? [{ id: MESSAGE_ID }] : [] }
  })

  const created: Array<Record<string, unknown>> = []
  const writeEm = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      created.push(data)
      return data
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => {
      if (options.flushError) throw options.flushError
    }),
  }
  const em = {
    getKysely: () => db,
    fork: jest.fn(() => writeEm),
  }
  findOneWithDecryptionMock.mockReset().mockResolvedValueOnce(null).mockResolvedValue(options.existingAfter ?? null)
  return { em, writeEm, recorded, created }
}

function makeContainer(options: { hub?: boolean } = {}) {
  return {
    resolve: (name: string) => {
      if (name === 'communicationChannelsBuildChannelInboxPredicate') {
        return options.hub === false ? undefined : buildChannelInboxPredicate
      }
      return null
    },
  }
}

async function run(harness: Harness, scope = SCOPE, container = makeContainer()) {
  return ensureChannelInboxRecipient(container as never, harness.em as never, scope, MESSAGE_ID)
}

describe('ensureChannelInboxRecipient (#6106)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    canUseChannelThreadFallbackMock.mockResolvedValue(true)
  })

  it('creates the caller unread channel state for an eligible channel-inbox message', async () => {
    const harness = makeHarness({ eligible: true, existingAfter: { id: 'recipient-1' } })

    const recipient = await run(harness)

    expect(harness.created).toEqual([
      { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, messageId: MESSAGE_ID, recipientUserId: SCOPE.userId, status: 'unread' },
    ])
    expect(harness.writeEm.flush).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      harness.em,
      MessageChannelInboxState,
      { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId, messageId: MESSAGE_ID, recipientUserId: SCOPE.userId, deletedAt: null },
      undefined,
      SCOPE,
    )
    expect(recipient).toEqual({ id: 'recipient-1' })
  })

  it('checks eligibility with the very clause the list uses, scoped to the message', async () => {
    const harness = makeHarness({ eligible: true })

    await run(harness)

    const compiled = harness.recorded[0]!
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('"m"."id" = $')
    expect(text).toContain('"m"."tenant_id" = $')
    expect(text).toContain('"m"."deleted_at" is null')
    expect(text).toContain('"m"."is_draft" = $')
    expect(text).toContain('"m"."organization_id" = $')
    expect(text).toContain('"mcl"."direction" = $')
    expect(text).toContain('"ctm"."assigned_user_id" is null')
    expect(text).toMatch(/not exists \(select 1 as "one" from "message_recipients" as "rx"/)
    expect(compiled.parameters).toEqual(
      expect.arrayContaining([MESSAGE_ID, SCOPE.tenantId, SCOPE.organizationId, 'public', 'inbound', SCOPE.userId]),
    )
  })

  it('scopes an organization-less caller to organization-less messages', async () => {
    const harness = makeHarness({ eligible: true })

    await run(harness, { ...SCOPE, organizationId: null })

    expect(harness.recorded[0]!.sql.replace(/\s+/g, ' ')).toContain('"m"."organization_id" is null')
  })

  it('creates nothing when the message is not a channel-inbox message for the caller', async () => {
    const harness = makeHarness({ eligible: false })

    await expect(run(harness)).resolves.toBeNull()
    expect(harness.writeEm.create).not.toHaveBeenCalled()
    expect(harness.writeEm.flush).not.toHaveBeenCalled()
  })

  it('creates nothing without messages.view, and does not even query', async () => {
    canUseChannelThreadFallbackMock.mockResolvedValue(false)
    const harness = makeHarness({ eligible: true })

    await expect(run(harness)).resolves.toBeNull()
    expect(harness.recorded).toHaveLength(0)
    expect(harness.writeEm.create).not.toHaveBeenCalled()
  })

  it('creates nothing when the channels hub is not installed', async () => {
    const harness = makeHarness({ eligible: true })

    await expect(run(harness, SCOPE, makeContainer({ hub: false }))).resolves.toBeNull()
    expect(harness.recorded).toHaveLength(0)
    expect(harness.writeEm.create).not.toHaveBeenCalled()
  })

  it('reads the row back when a concurrent first open already created it', async () => {
    const harness = makeHarness({
      eligible: true,
      flushError: new Error('duplicate key value violates unique constraint'),
      existingAfter: { id: 'recipient-from-other-request' },
    })

    await expect(run(harness)).resolves.toEqual({ id: 'recipient-from-other-request' })
  })

  it('defaults only an eligible untouched preview to unread without creating state', async () => {
    const harness = makeHarness({ eligible: true })
    const preview = () => ensureChannelInboxRecipient(makeContainer() as never, harness.em as never, SCOPE, MESSAGE_ID, 'preview')
    await expect(preview()).resolves.toEqual({ status: 'unread', readAt: null })
    findOneWithDecryptionMock.mockResolvedValueOnce({ status: 'deleted', deletedAt: new Date() })
    await expect(preview()).resolves.toBeNull()
    await expect(ensureChannelInboxRecipient(makeContainer() as never, harness.em as never, SCOPE, MESSAGE_ID, 'read')).resolves.toBeNull()
    expect(harness.em.fork).not.toHaveBeenCalled()
    expect(harness.writeEm.flush).not.toHaveBeenCalled()
  })

  it('prunes stale channel state when the message is no longer eligible or messages.view is revoked', async () => {
    const nativeDelete = jest.fn(async () => 1)
    const ineligible = makeHarness({ eligible: false })
    Object.assign(ineligible.em, { nativeDelete })

    await expect(run(ineligible)).resolves.toBeNull()
    expect(nativeDelete).toHaveBeenCalledWith(MessageChannelInboxState, {
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      recipientUserId: SCOPE.userId,
      messageId: MESSAGE_ID,
    })

    nativeDelete.mockClear()
    canUseChannelThreadFallbackMock.mockResolvedValue(false)
    const revoked = makeHarness({ eligible: true })
    Object.assign(revoked.em, { nativeDelete })

    await expect(run(revoked)).resolves.toBeNull()
    expect(nativeDelete).toHaveBeenCalledWith(MessageChannelInboxState, {
      tenantId: SCOPE.tenantId,
      organizationId: SCOPE.organizationId,
      recipientUserId: SCOPE.userId,
      messageId: MESSAGE_ID,
    })
  })

  it('does nothing without a user or tenant', async () => {
    const harness = makeHarness({ eligible: true })

    await expect(run(harness, { ...SCOPE, userId: '' })).resolves.toBeNull()
    expect(harness.recorded).toHaveLength(0)
  })

  it('clearChannelInboxStatesForThreads deletes all provided threads in one scoped query', async () => {
    const harness = makeHarness({ eligible: true })
    await clearChannelInboxStatesForThreads(
      harness.em as never,
      { tenantId: SCOPE.tenantId, organizationId: SCOPE.organizationId },
      ['thread-1', 'thread-2', 'thread-1'],
    )

    expect(harness.recorded).toHaveLength(1)
    expect(harness.recorded[0]!.sql).toContain('delete from "message_channel_inbox_states"')
    expect(harness.recorded[0]!.sql).toContain('"m"."thread_id" in ($')
    expect(harness.recorded[0]!.parameters).toEqual(
      expect.arrayContaining([SCOPE.tenantId, SCOPE.organizationId, 'thread-1', 'thread-2']),
    )
  })

  it('pruneIneligibleChannelInboxStatesForTenant batches deletions per organization scope', async () => {
    const recorded: CompiledQuery[] = []
    const db = new Kysely<MessagesParticipantScopeDatabase>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
      },
    })
    jest.spyOn(db.getExecutor(), 'executeQuery').mockImplementation(async (query) => {
      recorded.push(query)
      return {
        rows: [
          { recipient_user_id: 'user-a', organization_id: 'org-1' },
          { recipient_user_id: 'user-b', organization_id: 'org-1' },
          { recipient_user_id: 'user-c', organization_id: 'org-1' },
          { recipient_user_id: 'user-d', organization_id: null },
        ],
      }
    })
    const nativeDelete = jest.fn(async () => 2)
    canUseChannelThreadFallbackMock.mockImplementation(async (_ctx: unknown, scope: { userId: string }) => scope.userId === 'user-c')

    await pruneIneligibleChannelInboxStatesForTenant(
      { getKysely: () => db, nativeDelete } as never,
      makeContainer() as never,
      SCOPE.tenantId,
    )

    expect(nativeDelete).toHaveBeenCalledTimes(2)
    expect(nativeDelete).toHaveBeenCalledWith(MessageChannelInboxState, {
      tenantId: SCOPE.tenantId,
      organizationId: 'org-1',
      recipientUserId: { $in: ['user-a', 'user-b'] },
    })
    expect(nativeDelete).toHaveBeenCalledWith(MessageChannelInboxState, {
      tenantId: SCOPE.tenantId,
      organizationId: null,
      recipientUserId: 'user-d',
    })
  })
})

describe('isChannelInboxRecipientEligible', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    canUseChannelThreadFallbackMock.mockResolvedValue(true)
  })

  it('returns true for an eligible message with the channel-inbox hub registered and verifies compiled SQL clauses without writing', async () => {
    const nativeDelete = jest.fn(async () => 1)
    const harness = makeHarness({ eligible: true })
    Object.assign(harness.em, { nativeDelete })

    await expect(
      isChannelInboxRecipientEligible(makeContainer() as never, harness.em as never, SCOPE, MESSAGE_ID),
    ).resolves.toBe(true)

    expect(harness.recorded).toHaveLength(1)
    const compiled = harness.recorded[0]!
    const text = compiled.sql.replace(/\s+/g, ' ')
    expect(text).toContain('"m"."id" = $')
    expect(text).toContain('"m"."tenant_id" = $')
    expect(text).toContain('"m"."deleted_at" is null')
    expect(text).toContain('"m"."is_draft" = $')
    expect(text).toContain('"m"."organization_id" = $')
    expect(text).toContain('"mcl"."direction" = $')
    expect(text).toContain('"ctm"."assigned_user_id" is null')
    expect(text).toMatch(/not exists \(select 1 as "one" from "message_recipients" as "rx"/)
    expect(compiled.parameters).toEqual(
      expect.arrayContaining([MESSAGE_ID, SCOPE.tenantId, false, SCOPE.organizationId, 'public', 'inbound', SCOPE.userId]),
    )
    expect(harness.em.fork).not.toHaveBeenCalled()
    expect(harness.writeEm.create).not.toHaveBeenCalled()
    expect(harness.writeEm.flush).not.toHaveBeenCalled()
    expect(nativeDelete).not.toHaveBeenCalled()
  })

  it('returns false for an ineligible message without writing or pruning', async () => {
    const nativeDelete = jest.fn(async () => 1)
    const harness = makeHarness({ eligible: false })
    Object.assign(harness.em, { nativeDelete })

    await expect(
      isChannelInboxRecipientEligible(makeContainer() as never, harness.em as never, SCOPE, MESSAGE_ID),
    ).resolves.toBe(false)

    expect(harness.recorded).toHaveLength(1)
    expect(harness.em.fork).not.toHaveBeenCalled()
    expect(nativeDelete).not.toHaveBeenCalled()
  })

  it('returns false without querying when canUseChannelThreadFallback returns false', async () => {
    canUseChannelThreadFallbackMock.mockResolvedValue(false)
    const harness = makeHarness({ eligible: true })

    await expect(
      isChannelInboxRecipientEligible(makeContainer() as never, harness.em as never, SCOPE, MESSAGE_ID),
    ).resolves.toBe(false)

    expect(harness.recorded).toHaveLength(0)
  })

  it('returns false without querying when the channel-inbox hub is absent', async () => {
    const harness = makeHarness({ eligible: true })

    await expect(
      isChannelInboxRecipientEligible(makeContainer({ hub: false }) as never, harness.em as never, SCOPE, MESSAGE_ID),
    ).resolves.toBe(false)

    expect(harness.recorded).toHaveLength(0)
  })

  it('scopes organizationId: null to organization-less messages and concrete org to that organization', async () => {
    const nullOrgHarness = makeHarness({ eligible: true })
    await expect(
      isChannelInboxRecipientEligible(
        makeContainer() as never,
        nullOrgHarness.em as never,
        { ...SCOPE, organizationId: null },
        MESSAGE_ID,
      ),
    ).resolves.toBe(true)
    const nullOrgSql = nullOrgHarness.recorded[0]!.sql.replace(/\s+/g, ' ')
    expect(nullOrgSql).toContain('"m"."organization_id" is null')
    expect(nullOrgSql).not.toContain('"m"."organization_id" = $')

    const concreteOrgHarness = makeHarness({ eligible: true })
    await expect(
      isChannelInboxRecipientEligible(
        makeContainer() as never,
        concreteOrgHarness.em as never,
        SCOPE,
        MESSAGE_ID,
      ),
    ).resolves.toBe(true)
    const concreteOrgSql = concreteOrgHarness.recorded[0]!.sql.replace(/\s+/g, ' ')
    expect(concreteOrgSql).toContain('"m"."organization_id" = $')
    expect(concreteOrgHarness.recorded[0]!.parameters).toContain(SCOPE.organizationId)
  })
})
