/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTelemetryRuntime, resetTelemetryRuntime, type TelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { Message, MessageRecipient } from '../../data/entities'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from '../channelThreadAccess'
import { createMessageAuditRedactionProvider } from '../auditRedaction'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const tenantId = '10000000-0000-4000-8000-000000000001'
const otherTenantId = '10000000-0000-4000-8000-000000000002'
const organizationId = '20000000-0000-4000-8000-000000000001'
const otherOrganizationId = '20000000-0000-4000-8000-000000000002'
const senderId = '30000000-0000-4000-8000-000000000001'
const recipientId = '30000000-0000-4000-8000-000000000002'
const auditorId = '30000000-0000-4000-8000-000000000003'
const messageId = '40000000-0000-4000-8000-000000000001'
const threadId = '50000000-0000-4000-8000-000000000001'
const scope = { tenantId, organizationId }
const mockEm = {} as EntityManager

function makeMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: messageId,
    tenantId,
    organizationId,
    senderUserId: senderId,
    visibility: 'internal',
    isDraft: false,
    threadId,
    sourceEntityType: null,
    ...overrides,
  }
}

function makeSnapshot(overrides: Record<string, unknown> = {}, recipients: unknown[] = [
  { messageId, recipientUserId: recipientId, deletedAt: null },
]) {
  return {
    message: {
      id: messageId,
      visibility: 'internal',
      isDraft: false,
      threadId,
      sourceEntityType: null,
      subject: 'Confidential subject',
      body: 'Confidential body',
      ...overrides,
    },
    recipients,
  }
}

function makeEntry(overrides: Partial<ActionLog> = {}): ActionLog {
  return {
    id: 'action-1',
    tenantId,
    organizationId,
    resourceKind: 'messages.message',
    resourceId: messageId,
    snapshotBefore: null,
    snapshotAfter: makeSnapshot(),
    changesJson: { body: ['old', 'Confidential body'] },
    ...overrides,
  } as unknown as ActionLog
}

function makeContainer({ canAccessChannel = false, hasFeature = true } = {}) {
  const rbac = { userHasAllFeatures: jest.fn().mockResolvedValue(hasFeature) }
  const resolveChannel = jest.fn().mockResolvedValue(canAccessChannel ? { canAccess: true } : { canAccess: false })
  return {
    rbac,
    resolveChannel,
    container: {
      resolve: <T>(name: string) => {
        if (name === 'rbacService') return rbac as T
        if (name === 'communicationChannelsResolveChannelThreadAccess') return resolveChannel as T
        throw new Error(`Missing ${name}`)
      },
    },
  }
}

async function runProvider(
  viewerUserId: string | null,
  entries: ActionLog[],
  options?: { scope?: { tenantId: string; organizationId: string | null }; canAccessChannel?: boolean; hasFeature?: boolean },
) {
  const { container, rbac, resolveChannel } = makeContainer(options)
  const provider = createMessageAuditRedactionProvider(container)
  const effectiveScope = options?.scope ?? scope
  const ctx = await provider.loadContext(mockEm, effectiveScope, viewerUserId, entries)
  return {
    rbac,
    resolveChannel,
    results: entries.map((entry) => provider.redactEntry(entry, ctx)),
  }
}

function mockEntities(messages: unknown[], recipients: unknown[] = []) {
  ;(findWithDecryption as jest.Mock).mockImplementation(async (_em, entity) => {
    if (entity === Message) return messages
    if (entity === MessageRecipient) return recipients
    return []
  })
}

function redacted(entry: ActionLog) {
  return { ...entry, snapshotBefore: null, snapshotAfter: null, changesJson: null }
}

describe('createMessageAuditRedactionProvider', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEntities([makeMessage()], [{ id: 'rec-1', messageId }])
  })

  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('allows the sender to read sent and draft history', async () => {
    mockEntities([makeMessage({ isDraft: true })])
    const draft = makeEntry({
      snapshotBefore: makeSnapshot({ isDraft: true, body: 'Draft v1' }),
      snapshotAfter: makeSnapshot({ isDraft: true, body: 'Draft v2' }),
    })

    const { results } = await runProvider(senderId, [draft])
    expect(results).toEqual([draft])
  })

  it('allows an active recipient to read sent history only when included in every non-null snapshot', async () => {
    const sent = makeEntry()
    const draftUpdate = makeEntry({
      id: 'action-2',
      snapshotBefore: makeSnapshot({ isDraft: true }),
      snapshotAfter: makeSnapshot({ isDraft: false }),
    })
    const beforeRecipientAdded = makeEntry({
      id: 'action-3',
      snapshotBefore: makeSnapshot({}, []),
      snapshotAfter: makeSnapshot(),
    })

    const { results } = await runProvider(recipientId, [sent, draftUpdate, beforeRecipientAdded])
    expect(results).toEqual([sent, redacted(draftUpdate), redacted(beforeRecipientAdded)])
  })

  it('denies a non-participant (including admin) for internal and null-visibility messages without mutating source entries', async () => {
    const internal = makeEntry()
    const nullVisibility = makeEntry({ id: 'action-2', snapshotAfter: makeSnapshot({ visibility: null }) })
    mockEntities([makeMessage({ visibility: null })])

    const { results } = await runProvider(auditorId, [internal, nullVisibility], { canAccessChannel: true, hasFeature: true })
    expect(results).toEqual([redacted(internal), redacted(nullVisibility)])
    expect(internal.snapshotAfter).not.toBeNull()
  })

  it('denies a recipient when current recipient row is missing/revoked or snapshot marks recipient deleted', async () => {
    mockEntities([makeMessage()], [])
    const entry = makeEntry()
    expect((await runProvider(recipientId, [entry])).results).toEqual([redacted(entry)])

    mockEntities([makeMessage()], [{ id: 'rec-1', messageId }])
    const deletedInSnapshot = makeEntry({
      snapshotAfter: makeSnapshot({}, [{ messageId, recipientUserId: recipientId, deletedAt: '2026-12-01T11:00:00.000Z' }]),
    })
    expect((await runProvider(recipientId, [deletedInSnapshot])).results).toEqual([redacted(deletedInSnapshot)])
  })

  it('denies non-participants for public non-channel messages', async () => {
    mockEntities([makeMessage({ visibility: 'public', sourceEntityType: null })])
    const entry = makeEntry({ snapshotAfter: makeSnapshot({ visibility: 'public', sourceEntityType: null }) })

    const { results, resolveChannel } = await runProvider(auditorId, [entry], { canAccessChannel: true, hasFeature: true })
    expect(results).toEqual([redacted(entry)])
    expect(resolveChannel).not.toHaveBeenCalled()
  })

  it('allows channel-authorized viewer for public channel-linked history only if every snapshot was public on that thread', async () => {
    mockEntities([makeMessage({ visibility: 'public', sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE })])
    const publicEntry = makeEntry({
      snapshotAfter: makeSnapshot({ visibility: 'public', sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE }),
    })
    const previouslyInternal = makeEntry({
      id: 'action-2',
      snapshotBefore: makeSnapshot({ visibility: 'internal', sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE }),
      snapshotAfter: makeSnapshot({ visibility: 'public', sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE }),
    })

    const allowed = await runProvider(auditorId, [publicEntry, previouslyInternal], { canAccessChannel: true, hasFeature: true })
    expect(allowed.results).toEqual([publicEntry, redacted(previouslyInternal)])

    const denied = await runProvider(auditorId, [publicEntry], { canAccessChannel: false, hasFeature: true })
    expect(denied.results).toEqual([redacted(publicEntry)])
  })

  it('denies when current message is missing, deleted, draft, or in another tenant/org', async () => {
    const entry = makeEntry()
    mockEntities([])
    expect((await runProvider(auditorId, [entry])).results).toEqual([redacted(entry)])

    mockEntities([makeMessage({ isDraft: true })], [{ id: 'rec-1', messageId }])
    expect((await runProvider(recipientId, [entry])).results).toEqual([redacted(entry)])

    mockEntities([makeMessage()], [{ id: 'rec-1', messageId }])
    const wrongTenant = makeEntry({ tenantId: otherTenantId })
    const wrongOrg = makeEntry({ organizationId: otherOrganizationId })
    expect((await runProvider(senderId, [wrongTenant, wrongOrg])).results).toEqual([redacted(wrongTenant), redacted(wrongOrg)])

    const missingTenantScope = await runProvider(senderId, [entry], { scope: { tenantId: '', organizationId: null } })
    expect(missingTenantScope.results).toEqual([redacted(entry)])
  })

  it('denies diff-only entries, malformed legacy snapshots, invalid viewer ids, and non-message resourceKinds', async () => {
    const diffOnly = makeEntry({ snapshotBefore: null, snapshotAfter: null, changesJson: { body: ['a', 'b'] } })
    const malformed = makeEntry({ id: 'action-2', snapshotAfter: { message: { id: messageId }, recipients: 'invalid' } })
    const conversation = makeEntry({ id: 'action-3', resourceKind: 'messages.conversation' })

    expect((await runProvider(recipientId, [diffOnly, malformed, conversation])).results).toEqual([
      redacted(diffOnly),
      redacted(malformed),
      redacted(conversation),
    ])

    expect((await runProvider('not-a-uuid', [makeEntry()])).results).toEqual([redacted(makeEntry())])
  })

  it('reports telemetry and fails closed when authority lookup throws', async () => {
    const reportError = jest.fn()
    registerTelemetryRuntime({ reportError } as unknown as TelemetryRuntime)
    const dbError = new Error('database unavailable')
    ;(findWithDecryption as jest.Mock).mockRejectedValueOnce(dbError)
    const entry = makeEntry()

    const { results } = await runProvider(senderId, [entry])
    expect(results).toEqual([redacted(entry)])
    expect(reportError).toHaveBeenCalledWith(dbError, {
      module: 'messages',
      code: 'messages.audit_visibility_failed',
    })
  })
})

describe('BCC redaction in audit snapshots (#13961)', () => {
  const bccUser1 = '40000000-0000-4000-8000-000000000003'
  const bccUser2 = '40000000-0000-4000-8000-000000000004'
  const toRow = { messageId, recipientUserId: viewerId, recipientType: 'to', deletedAt: null }
  const bccRow1 = { messageId, recipientUserId: bccUser1, recipientType: 'bcc', deletedAt: null }
  const bccRow2 = { messageId, recipientUserId: bccUser2, recipientType: 'bcc', deletedAt: null }

  it('keeps all BCC recipients for the author', async () => {
    loadRows.mockResolvedValueOnce([liveMessage()])
    const entry = log({
      snapshotAfter: snapshot({}, [toRow, bccRow1, bccRow2]),
      changesJson: { recipients: { from: [], to: [toRow, bccRow1, bccRow2] } },
    })

    await expect(redact([entry], senderId)).resolves.toEqual([entry])
  })

  it('redacts all BCC recipients from snapshots and changesJson for a to recipient', async () => {
    loadRows.mockResolvedValueOnce([liveMessage()]).mockResolvedValueOnce([toRow])
    const entry = log({
      snapshotAfter: snapshot({}, [toRow, bccRow1, bccRow2]),
      changesJson: { recipients: { from: [], to: [toRow, bccRow1, bccRow2] } },
    })

    const [result] = await redact([entry], viewerId)
    expect((result.snapshotAfter as { recipients: unknown[] }).recipients).toEqual([toRow])
    expect((result.changesJson as { recipients: { to: unknown[] } }).recipients.to).toEqual([toRow])
    expect(JSON.stringify(result)).not.toContain(bccUser1)
    expect(JSON.stringify(result)).not.toContain(bccUser2)
  })

  it('keeps only the viewer own BCC row for a BCC recipient and hides other BCC recipients', async () => {
    loadRows.mockResolvedValueOnce([liveMessage()]).mockResolvedValueOnce([bccRow1])
    const entry = log({
      snapshotAfter: snapshot({}, [toRow, bccRow1, bccRow2]),
    })

    const [result] = await redact([entry], bccUser1)
    expect((result.snapshotAfter as { recipients: unknown[] }).recipients).toEqual([toRow, bccRow1])
    expect(JSON.stringify(result)).not.toContain(bccUser2)
  })

  it('redacts all BCC recipients for a channel-thread non-participant viewer', async () => {
    const publicFields = { visibility: 'public', sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE, threadId } as const
    loadRows.mockResolvedValueOnce([liveMessage(publicFields)])
    channelAccess.mockResolvedValueOnce(true)
    const entry = log({
      snapshotAfter: snapshot(publicFields, [toRow, bccRow1]),
    })

    const [result] = await redact([entry], viewerId)
    expect((result.snapshotAfter as { recipients: unknown[] }).recipients).toEqual([toRow])
    expect(JSON.stringify(result)).not.toContain(bccUser1)
  })
})
