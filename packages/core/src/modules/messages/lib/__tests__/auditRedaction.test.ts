import type { EntityManager } from '@mikro-orm/postgresql'
import type { ActionLog } from '@open-mercato/core/modules/audit_logs/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { Message, MessageRecipient } from '../../data/entities'
import { createMessageAuditRedactionProvider } from '../auditRedaction'
import { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from '../channelThreadAccess'
import { hasChannelThreadReadAccess } from '../routeHelpers'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../routeHelpers', () => ({ hasChannelThreadReadAccess: jest.fn() }))

const messageId = '10000000-0000-4000-8000-000000000001'
const tenantId = '20000000-0000-4000-8000-000000000001'
const organizationId = '30000000-0000-4000-8000-000000000001'
const senderId = '40000000-0000-4000-8000-000000000001'
const viewerId = '40000000-0000-4000-8000-000000000002'
const threadId = '50000000-0000-4000-8000-000000000001'
const scope = { tenantId, organizationId }
const em = {} as EntityManager
const loadRows = jest.mocked(findWithDecryption)
const channelAccess = jest.mocked(hasChannelThreadReadAccess)
const provider = createMessageAuditRedactionProvider({ resolve: jest.fn() })

function snapshot(message: Record<string, unknown> = {}, recipients: Array<Record<string, unknown>> = []) {
  return {
    message: { id: messageId, senderUserId: senderId, subject: 'subject', body: 'body', isDraft: false, ...message },
    recipients,
  }
}

function log(fields: Partial<ActionLog> = {}): ActionLog {
  return {
    resourceId: messageId,
    resourceKind: 'messages.message',
    tenantId,
    organizationId,
    snapshotAfter: snapshot(),
    snapshotBefore: null,
    changesJson: { 'message.body': { from: 'old', to: 'body' } },
    ...fields,
  } as ActionLog
}

function liveMessage(fields: Partial<Message> = {}): Message {
  return Object.assign(new Message(), { id: messageId, senderUserId: senderId, isDraft: false, ...fields })
}

const recipient = { messageId, recipientUserId: viewerId, deletedAt: null }

async function redact(entries: ActionLog[], viewer = viewerId, readScope: { tenantId: string; organizationId: string | null } = scope) {
  const readable = await provider.loadContext(em, readScope, viewer, entries)
  return entries.map((entry) => provider.redactEntry(entry, readable))
}

const suppressed = { snapshotAfter: null, snapshotBefore: null, changesJson: null }

beforeEach(() => {
  jest.resetAllMocks()
  loadRows.mockResolvedValue([])
})

it('preserves the log row and strips all content for unrelated readers, even on an internal channel note', async () => {
  loadRows.mockResolvedValueOnce([liveMessage({ sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE })])
  const entry = log()

  await expect(redact([entry])).resolves.toEqual([{ ...entry, ...suppressed }])

  expect(entry.snapshotAfter).toEqual(snapshot())
  expect(channelAccess).not.toHaveBeenCalled()
  expect(loadRows).toHaveBeenNthCalledWith(1, em, Message, {
    id: { $in: [messageId] }, tenantId, organizationId, deletedAt: null,
  }, expect.any(Object), scope)
})

it('retains the sender’s draft history without loading recipients', async () => {
  loadRows.mockResolvedValueOnce([liveMessage({ isDraft: true })])
  const entry = log({ snapshotAfter: snapshot({ isDraft: true }) })

  await expect(redact([entry], senderId)).resolves.toEqual([entry])
  expect(loadRows).toHaveBeenCalledTimes(1)
})

it('requires a current recipient and a historical grant for each saved version', async () => {
  loadRows.mockResolvedValueOnce([liveMessage()]).mockResolvedValueOnce([recipient])
  const visible = log({ snapshotAfter: snapshot({}, [recipient]) })
  const previouslyPrivate = log({ snapshotBefore: snapshot(), snapshotAfter: visible.snapshotAfter })
  const historicalDraft = log({ snapshotBefore: snapshot({ isDraft: true }, [recipient]), snapshotAfter: visible.snapshotAfter })
  const malformedHistory = log({ snapshotAfter: { message: 'invalid' } })

  await expect(redact([visible, previouslyPrivate, historicalDraft, malformedHistory])).resolves.toEqual([
    visible,
    { ...previouslyPrivate, ...suppressed },
    { ...historicalDraft, ...suppressed },
    { ...malformedHistory, ...suppressed },
  ])
  expect(loadRows).toHaveBeenNthCalledWith(2, em, MessageRecipient, {
    messageId: { $in: [messageId] }, recipientUserId: viewerId, deletedAt: null,
  }, expect.any(Object), scope)
})

it('suppresses content for a former recipient and for a missing message', async () => {
  loadRows.mockResolvedValueOnce([liveMessage()])
  const entry = log({ snapshotAfter: snapshot({}, [recipient]) })
  await expect(redact([entry])).resolves.toEqual([{ ...entry, ...suppressed }])
  await expect(redact([entry], senderId)).resolves.toEqual([{ ...entry, ...suppressed }])
})

it('requires current channel access and matching public history before including a nonparticipant’s content', async () => {
  const publicFields = { visibility: 'public', sourceEntityType: EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE, threadId } as const
  loadRows.mockResolvedValueOnce([liveMessage(publicFields)])
  channelAccess.mockResolvedValueOnce(true)
  const publicEntry = log({ snapshotAfter: snapshot(publicFields) })
  const transitioned = log({ snapshotBefore: snapshot(), snapshotAfter: snapshot(publicFields) })

  await expect(redact([publicEntry, transitioned, publicEntry])).resolves.toEqual([
    publicEntry,
    { ...transitioned, ...suppressed },
    publicEntry,
  ])
  expect(channelAccess).toHaveBeenCalledTimes(1)

  loadRows.mockResolvedValueOnce([liveMessage(publicFields)])
  channelAccess.mockResolvedValueOnce(false)
  await expect(redact([publicEntry])).resolves.toEqual([{ ...publicEntry, ...suppressed }])
})

it('does not load authorities for another scope, malformed identifiers, or a non-user identity', async () => {
  const wrongTenant = log({ tenantId: 'other-tenant' })
  const invalidMessage = log({ resourceId: 'not-a-uuid' })
  const entry = log()
  await expect(redact([wrongTenant, invalidMessage, entry], viewerId, { tenantId, organizationId: null })).resolves.toEqual(
    [wrongTenant, invalidMessage, entry].map((item) => ({ ...item, ...suppressed })),
  )
  await expect(redact([entry], `api_key:${viewerId}`)).resolves.toEqual([{ ...entry, ...suppressed }])
  expect(loadRows).not.toHaveBeenCalled()
})

it('fails closed when the authority lookup is unavailable', async () => {
  loadRows.mockRejectedValueOnce(new Error('database unavailable'))
  const entry = log()
  await expect(redact([entry])).resolves.toEqual([{ ...entry, ...suppressed }])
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
