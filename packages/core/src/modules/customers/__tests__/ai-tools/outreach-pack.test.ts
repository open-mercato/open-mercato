import './scope-fixture'
import { CHANNEL_EMAIL_READER, MESSAGE_DELIVERY_READER } from '@open-mercato/core/helpers/email/deliveryReaders'
import { createRecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { runCustomerApi } from '../../ai-tools/api-operation'
import outreachAiTools from '../../ai-tools/outreach-pack'
import { metadata as emailThreadsMetadata } from '../../api/people/[id]/email-threads/route'
import { CustomerDeal, CustomerDealPersonLink, CustomerEntity, CustomerInteraction } from '../../data/entities'
import { evaluateCrmOutreachSuppression } from '../../lib/outreachSuppression'
import type { CustomersToolContext } from '../../ai-tools/types'
import { makeCtx } from './shared'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(), findWithDecryption: jest.fn(),
}))
jest.mock('../../ai-tools/api-operation', () => ({ runCustomerApi: jest.fn() }))
jest.mock('../../lib/outreachSuppression', () => ({
  ...jest.requireActual('../../lib/outreachSuppression'), evaluateCrmOutreachSuppression: jest.fn(),
}))

const personId = 'c60508e1-1fd0-4506-8a53-1b2580c03ba7'
const userChannelId = '36cf169e-aa1c-4c8f-a429-07c55404eb4e'
const messageId = '380c50b9-addd-4817-aac7-de32dd081276'
const deliveryFailureId = '05c9db1f-e33a-4f4f-855b-9b890506b91e'
const dealId = 'aa8b686f-cba1-4f40-8d75-9d79c5bb7b55'
const recipient = 'contact@example.test'
const draft = { personId, userChannelId, subject: 'Demo follow-up', body: 'Would Tuesday work?' }
const createdAt = '2026-07-01T10:00:00.000Z'
const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const openDeal = { ...scope, id: dealId, status: 'open', closureOutcome: null, closedAt: null, updatedAt: new Date(createdAt) }
const owner = 'user-1'
const identity = { id: userChannelId, channelType: 'email', address: 'sales@example.test', lifecycleGeneration: '2' }
const api = jest.mocked(runCustomerApi)
const policy = jest.mocked(evaluateCrmOutreachSuppression)
const one = jest.mocked(findOneWithDecryption)
const many = jest.mocked(findWithDecryption)
const readJointEmail = jest.fn()
const readOutboundEmail = jest.fn()
const validate = jest.fn()
const outbound = {
  id: 'outbound-link', messageId, direction: 'outbound', authoredByViewer: true, sentAt: createdAt, to: [recipient],
  rfcMessageId: '<message@example.test>', references: ['<start@example.test>'], bodyText: 'Previous question',
}
const reply = {
  id: 'inbound-link', messageId: '8b492bce-5c9d-4c15-96d2-629fa56282c8', direction: 'inbound',
  sentAt: '2026-07-02T10:00:00.000Z', fromEmail: recipient, bodyText: 'Stop, please.', to: ['operator@example.test'],
}
const original = {
  ...scope, messageId, direction: 'outbound', deliveryStatus: 'failed', createdAt: new Date(createdAt),
  channelMetadata: {
    crmPersonId: personId, deliveryFailureId, subject: draft.subject, to: [recipient], cc: [], bcc: [],
    outboundPolicyContext: { personId }, outboundRequiredPolicyIds: ['customers.crm_outreach'],
  },
  channelPayload: { text: draft.body },
}
const participant = { role: 'to', email: recipient, deliveryStatus: 'failed', sentAt: null }
const dealDelivery = {
  ...original,
  channelMetadata: {
    ...original.channelMetadata,
    outboundPolicyContext: { personId, objects: [{ entityModule: 'customers', entityType: 'deal', entityId: dealId }] },
  },
}

function context(fixture?: ReturnType<typeof createRecordAccessFixture>, disabledReader?: string) {
  const ctx = makeCtx({ userId: owner })
  ctx.container.resolve.mockImplementation((name: string) => {
    if (name === disabledReader) return undefined
    if (name === MESSAGE_DELIVERY_READER) return { readJointEmail }
    if (name === CHANNEL_EMAIL_READER) return { readOutboundEmail }
    if (name === 'accessScopeQueryHook') return fixture?.queryHook
    if (name === 'accessScopeFieldHook') return fixture?.fieldHook
    if (name === 'communicationChannelsValidateSenderChannel') return validate
    if (name === 'em') return ctx.em
    return undefined
  })
  return ctx as unknown as CustomersToolContext
}

function tool(name: string) {
  const match = outreachAiTools.find((candidate) => candidate.name === `customers.${name}`)
  if (!match) throw new Error(`Missing tool ${name}`)
  return match
}

function history(messages: unknown[]) {
  api.mockImplementation(async (_ctx, request) => {
    if (request.method === 'POST') return { messageId, queuedAt: createdAt, threadId: 'thread-1' }
    return { threads: [{ threadKey: 'thread-1', messages }] }
  })
}

function setupRecords(options: {
  address?: string; link?: object; participants?: object[]; sender?: string; deal?: object; detached?: boolean
} = {}) {
  one.mockImplementation(async (_em, entity) => {
    if (entity === CustomerEntity) return { ...scope, id: personId, primaryEmail: options.address ?? recipient, updatedAt: new Date(createdAt) }
    if (entity === CustomerDeal) return options.deal ?? openDeal
    if (entity === CustomerDealPersonLink) return options.detached ? null : { id: 'link' }
    return null
  })
  many.mockImplementation(async (_em, entity) => {
    if (entity === CustomerInteraction) return [{ id: 'interaction', externalMessageId: 'outbound-link' }]
    return []
  })
  readJointEmail.mockResolvedValue({
    sourceEntityId: userChannelId, senderUserId: options.sender ?? owner, participants: options.participants ?? [participant],
  })
  readOutboundEmail.mockResolvedValue(options.link ?? original)
}

type Evidence = { personId: string; proposalId: string; recipient: string; dealId?: string }
function approved(input: Evidence) {
  return { ...context(), approvedPendingActionId: 'approved', expectedRecordVersions: { [personId]: input.proposalId } }
}
async function preview(input: typeof draft & { parentMessageId?: string; dealId?: string } = draft) {
  const result = await tool('preview_email').handler(input, context()) as { sendInput: Evidence }
  return result.sendInput
}
async function delivery() {
  return await tool('get_email_delivery').handler({ personId, userChannelId, messageId }, context()) as {
    retryable: boolean; status: string; retryInput: Evidence; reasonCode?: string
  }
}
function writes() {
  return api.mock.calls.map(([, request]) => request).filter((request) => request.method === 'POST')
}

beforeEach(() => {
  jest.clearAllMocks()
  validate.mockResolvedValue({ ok: true, identity })
  policy.mockResolvedValue({ allowed: true, reasonCode: 'ALLOWED', evaluatedAt: createdAt, decisionRefs: [] })
  setupRecords()
  history([outbound])
})

it.each(['list_email_threads', 'preview_email', 'get_email_delivery', 'send_email', 'retry_email'])(
  '%s declares the features required by the email threads route',
  (name) => {
    expect(tool(name).requiredFeatures).toEqual(expect.arrayContaining(emailThreadsMetadata.GET.requireFeatures))
  },
)

it('lists only the operator’s email channel identities without provider state or credentials', async () => {
  api.mockResolvedValueOnce({ items: [
    { id: userChannelId, displayName: 'Sales', externalIdentifier: 'sales@example.test', channelType: 'email', status: 'connected', isActive: true, lastError: 'not for chat', credentialsRef: 'secret' },
    { id: 'unrelated', channelType: 'sms' },
  ] })
  const list = tool('list_sender_mailboxes')
  expect(list.requiredFeatures).toEqual(['communication_channels.connect_user_channel'])
  await expect(list.handler({}, context())).resolves.toEqual({ items: [
    { userChannelId, name: 'Sales', address: 'sales@example.test', type: 'email', status: 'connected', isActive: true },
  ] })
})

it.each(['api_key:key-1', 'creator-user'])('uses only a verified session user for mailbox access (%s)', async (userId) => {
  const ctx = { ...context(), userId, principalApiKeyId: 'key-1', apiKeyUserId: owner }
  await expect(tool('preview_email').handler(draft, ctx)).resolves.toMatchObject({ eligible: true })
  expect(validate).toHaveBeenCalledWith(ctx.container, { ...scope, userId: owner }, userChannelId, { includeIdentity: true })
})

it.each([
  { userId: owner, principalApiKeyId: 'key-1' },
  { userId: owner, apiKeyId: 'key-1', apiKeyUserId: owner },
  { userId: 'api_key:key-1', principalApiKeyId: 'key-2', apiKeyUserId: owner },
  { userId: 'api_key:key-1', principalApiKeyId: 'key-1', apiKeyId: 'key-2', apiKeyUserId: owner },
])('rejects unverified and mismatched mailbox identities (%j)', async (identity) => {
  const ctx = { ...context(), ...identity }
  await expect(tool('list_sender_mailboxes').handler({}, ctx)).resolves.toEqual({ items: [] })
  await expect(tool('preview_email').handler(draft, ctx)).rejects.toThrow('staff user')
  expect(validate).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
})

it('reads the scoped person email history with record guards, masking and bounded untrusted text', async () => {
  history([outbound, reply])
  const list = tool('list_email_threads')
  const result = await list.handler({ personId }, context(createRecordAccessFixture({
    fieldLevels: { 'customers:customer_interaction': { body: 'hidden' } },
  })))
  expect(api.mock.calls[0][1]).toEqual({ method: 'GET', path: `/customers/people/${personId}/email-threads` })
  expect(result).toMatchObject({ untrustedContent: true, threads: [{ messages: [{ messageId, bodyText: null }] }] })
  expect(JSON.stringify(result)).not.toContain('Previous question')
  expect(JSON.stringify(result)).not.toContain('Stop, please.')
  history([{ ...outbound, bodyText: 'a'.repeat(5000) }])
  await expect(list.handler({ personId }, context())).resolves.toMatchObject({
    threads: [{ messages: [{ bodyText: 'a'.repeat(4000), bodyTruncated: true }] }],
  })
})

it('never sends to a masked address or reveals it through delivery reconciliation', async () => {
  const fixture = createRecordAccessFixture({
    fieldLevels: { 'customers:customer_entity': { primaryEmail: 'masked' } }, maskValue: 'masked@example.test',
  })
  const ctx = makeCtx({ userId: owner })
  ctx.container.resolve.mockImplementation((name: string) => {
    if (name === 'accessScopeFieldHook') return fixture.fieldHook
    if (name === 'em') return ctx.em
    return undefined
  })
  await expect(tool('preview_email').handler(draft, ctx as never)).resolves.toEqual({
    eligible: false, reasonCode: 'RECIPIENT_UNRESOLVED',
  })
  await expect(tool('get_email_delivery').handler({ personId, userChannelId, messageId }, ctx as never))
    .rejects.toThrow('unavailable')
  expect(policy).not.toHaveBeenCalled()
  expect(api).not.toHaveBeenCalled()
})

it('uses the policy evaluator with the exact current primary recipient and an owned mailbox', async () => {
  const ctx = context()
  expect(tool('check_outreach_eligibility').requiredFeatures).toEqual(['customers.people.view', 'customers.email.compose'])
  await expect(tool('check_outreach_eligibility').handler({ personId, userChannelId }, ctx)).resolves.toMatchObject({
    eligible: true, recipient, policyId: 'customers.crm_outreach',
  })
  expect(policy).toHaveBeenCalledWith(expect.objectContaining({
    ...scope, requiredPolicyIds: ['customers.crm_outreach'],
    recipients: [{ destination: recipient, personId, role: 'to', inputIndex: 0 }],
  }))
  validate.mockResolvedValueOnce({ ok: false })
  await expect(tool('preview_email').handler(draft, ctx)).resolves.toEqual({ eligible: false, reasonCode: 'CHANNEL_UNAVAILABLE' })
  setupRecords({ address: 'missing' })
  await expect(tool('preview_email').handler(draft, ctx)).resolves.toEqual({ eligible: false, reasonCode: 'RECIPIENT_UNRESOLVED' })
  expect(writes()).toHaveLength(0)
})

it('cannot send a directly invoked, tampered, unapproved or differently approved draft', async () => {
  const send = tool('send_email')
  const input = await preview()
  expect(send.requiredFeatures).toEqual(['customers.people.view', 'customers.interactions.view', 'customers.email.compose'])
  expect(send.isMutation && send.isDestructive).toBe(true)
  await expect(send.handler(input, context())).rejects.toThrow('approval')
  await expect(send.handler(input, { ...approved(input), expectedRecordVersions: {} })).rejects.toThrow('approval')
  for (const patch of [
    { body: 'Changed' }, { recipient: 'other@example.test' }, { to: ['other@example.test'] },
    { scheduledAt: createdAt }, { bcc: ['other@example.test'] }, { visibility: 'shared' }, { stopOnReplySince: createdAt },
  ]) await expect(send.handler({ ...input, ...patch }, approved(input))).rejects.toThrow()
  expect(writes()).toHaveLength(0)
})

it('refuses a mailbox change, reconnection or non-email channel after review', async () => {
  const input = await preview()
  for (const change of [{ address: 'other@example.test' }, { lifecycleGeneration: '3' }, { channelType: 'sms' }]) {
    validate.mockResolvedValueOnce({ ok: true, identity: { ...identity, ...change } })
    await expect(tool('send_email').handler(input, approved(input))).rejects.toThrow()
  }
  expect(writes()).toHaveLength(0)
})

it('builds a meaningful review and queues a plain-text reply only after approval', async () => {
  const input = await preview({ ...draft, parentMessageId: messageId })
  const send = tool('send_email')
  await expect(send.loadBeforeRecord?.(input, context())).resolves.toMatchObject({
    entityType: 'customers.person', recordId: personId, recordVersion: input.proposalId,
    after: { ...draft, senderAddress: identity.address, recipient, parentMessageId: messageId, policyId: 'customers.crm_outreach', proposalId: input.proposalId },
  })
  expect(writes()).toHaveLength(0)
  await expect(send.handler(input, approved(input))).resolves.toMatchObject({
    status: 'queued', recordId: messageId, recipient, pendingActionId: 'approved', proposalId: input.proposalId,
  })
  expect(writes()).toEqual([{
    method: 'POST', path: `/customers/people/${personId}/emails`,
    body: {
      userChannelId, to: [recipient], subject: draft.subject, body: draft.body, bodyFormat: 'text', visibility: 'private',
      stopOnReplySince: expect.any(String),
      parentMessageId: messageId, inReplyTo: outbound.rfcMessageId, references: [...outbound.references, outbound.rfcMessageId],
    },
  }])
})

it.each(['SUPPRESSED_GLOBAL', 'SUPPRESSED_CHANNEL', 'POLICY_UNAVAILABLE'] as const)('rechecks %s at execution and fails closed', async (reasonCode) => {
  const input = await preview()
  const send = tool('send_email')
  await send.loadBeforeRecord?.(input, context())
  policy.mockResolvedValueOnce({ allowed: false, reasonCode, evaluatedAt: createdAt, decisionRefs: [] })
  await expect(send.handler(input, approved(input))).rejects.toThrow(reasonCode)
  expect(writes()).toHaveLength(0)
})

it('refuses stale contact addresses, inaccessible parents, changed conversations and follow-ups after a reply', async () => {
  const send = tool('send_email')
  const fresh = await preview()
  const followUp = await preview({ ...draft, parentMessageId: messageId })
  setupRecords({ address: 'other@example.test' })
  await expect(send.handler(fresh, approved(fresh))).rejects.toThrow('Stale')
  setupRecords()
  history([])
  await expect(send.handler(followUp, approved(followUp))).rejects.toThrow('PARENT_UNAVAILABLE')
  history([outbound, reply])
  await expect(send.handler(followUp, approved(followUp))).rejects.toThrow('REPLY_RECEIVED')
  await expect(send.handler(fresh, approved(fresh))).rejects.toThrow('Stale')
  expect(writes()).toHaveLength(0)
})

it('uses the original delivery failure and never resubmits a body or recipient list on retry', async () => {
  const result = await delivery()
  expect(readJointEmail).toHaveBeenCalledWith(scope, { messageId, senderUserId: owner, userChannelId })
  expect(readOutboundEmail).toHaveBeenCalledTimes(1)
  expect(readOutboundEmail).toHaveBeenCalledWith(scope, messageId)
  expect(result).toMatchObject({ status: 'failed', retryable: true, retryInput: { recipient, personId, userChannelId, retryMessageId: messageId, deliveryFailureId } })
  const retry = tool('retry_email')
  const input = result.retryInput
  await expect(retry.loadBeforeRecord?.(input, context())).resolves.toMatchObject({
    after: { body: draft.body, subject: draft.subject, recipient, deliveryFailureId, retryMessageId: messageId },
  })
  await expect(retry.handler(input, context())).rejects.toThrow('approval')
  await expect(retry.handler({ ...input, body: 'Edited' }, approved(input))).rejects.toThrow()
  await expect(retry.handler({ ...input, deliveryFailureId: messageId }, approved(input))).rejects.toThrow('Stale')
  await retry.handler(input, approved(input))
  expect(writes()).toEqual([{
    method: 'POST', path: `/customers/people/${personId}/emails`,
    body: { userChannelId, retryMessageId: messageId, deliveryFailureId, stopOnReplySince: expect.any(String) },
  }])
})

it('reuses the stored reply cutoff before offering or executing a retry', async () => {
  setupRecords({
    link: { ...original, channelMetadata: {
      ...original.channelMetadata, outboundPolicyContext: { personId, stopOnReplySince: createdAt },
    } },
  })
  const { retryInput } = await delivery()
  expect(policy).toHaveBeenCalledWith(expect.objectContaining({
    senderUserId: owner, policyContext: expect.objectContaining({ personId, stopOnReplySince: createdAt }),
  }))
  expect(retryInput).not.toHaveProperty('stopOnReplySince')
  policy.mockResolvedValue({ allowed: false, reasonCode: 'RECIPIENT_UNRESOLVED', evaluatedAt: createdAt, decisionRefs: [] })
  await expect(delivery()).resolves.toMatchObject({ retryable: false, reasonCode: 'RECIPIENT_UNRESOLVED' })
  await expect(tool('retry_email').handler(retryInput, approved(retryInput))).rejects.toThrow('RECIPIENT_UNRESOLVED')
  expect(writes()).toHaveLength(0)
})

it.each([MESSAGE_DELIVERY_READER, CHANNEL_EMAIL_READER])('blocks lookup and an approved retry without %s', async (reader) => {
  const { retryInput } = await delivery()
  const ctx = context(undefined, reader)
  readJointEmail.mockClear()
  readOutboundEmail.mockClear()
  await expect(tool('get_email_delivery').handler({ personId, userChannelId, messageId }, ctx)).rejects.toThrow('CRM delivery unavailable')
  await expect(tool('retry_email').handler(retryInput, { ...approved(retryInput), container: ctx.container }))
    .rejects.toThrow('CRM delivery unavailable')
  expect(readJointEmail).not.toHaveBeenCalled()
  expect(readOutboundEmail).not.toHaveBeenCalled()
  expect(writes()).toHaveLength(0)
})

it('refuses delivery lookup and reviewed retries when Messages is disabled', async () => {
  const { retryInput } = await delivery()
  const registry = jest.requireActual<typeof import('#generated/entities.ids.generated')>('#generated/entities.ids.generated')
  const withoutMessages = jest.replaceProperty(registry, 'E', new Proxy(registry.E, {
    get: (target, key) => key === 'messages' ? undefined : Reflect.get(target, key),
  }))
  readJointEmail.mockClear()
  try {
    await expect(delivery()).rejects.toThrow('CRM delivery unavailable')
    await expect(tool('retry_email').handler(retryInput, approved(retryInput))).rejects.toThrow('CRM delivery unavailable')
    expect(readJointEmail).not.toHaveBeenCalled()
    expect(writes()).toHaveLength(0)
  } finally {
    withoutMessages.restore()
  }
})

it('marks an ambiguous delivery unknown and refuses even a previously reviewed retry', async () => {
  const { retryInput } = await delivery()
  const retry = tool('retry_email')
  await retry.loadBeforeRecord?.(retryInput, context())
  setupRecords({ link: { ...original, channelMetadata: { ...original.channelMetadata, lastError: 'delivery_outcome_unknown' } } })
  const result = await delivery()
  expect(result).toMatchObject({ status: 'unknown', retryable: false })
  expect(result).not.toHaveProperty('retryInput')
  await expect(retry.loadBeforeRecord?.(retryInput, context())).rejects.toThrow('RETRY_UNAVAILABLE')
  await expect(retry.handler(retryInput, approved(retryInput))).rejects.toThrow('RETRY_UNAVAILABLE')
  expect(writes()).toHaveLength(0)
})

it('binds the open deal and its version to a reviewed email and retains it on the failure', async () => {
  setupRecords({ deal: { ...openDeal, status: 'in_progress' }, link: dealDelivery })
  const input = await preview({ ...draft, dealId })
  expect(input.dealId).toBe(dealId)
  expect(input.proposalId).not.toBe((await preview()).proposalId)
  expect(one).toHaveBeenCalledWith(expect.anything(), CustomerDealPersonLink, {
    deal: { ...scope, id: dealId, deletedAt: null, status: { $in: ['open', 'in_progress'] }, closedAt: null, closureOutcome: null },
    person: { ...scope, id: personId, kind: 'person', deletedAt: null },
  }, expect.objectContaining({ disableIdentityMap: true }), scope)
  const send = tool('send_email')
  await expect(send.loadBeforeRecord?.(input, context())).resolves.toMatchObject({
    after: { dealId, dealUpdatedAt: createdAt, recipient },
  })
  await expect(send.handler(input, approved(input))).resolves.toMatchObject({ status: 'queued', dealId })
  expect(writes()[0].body).toMatchObject({ dealId, to: [recipient] })
  const { retryInput } = await delivery()
  expect(retryInput).toMatchObject({ dealId, retryMessageId: messageId, deliveryFailureId })
  const retry = tool('retry_email')
  await expect(retry.loadBeforeRecord?.(retryInput, context())).resolves.toMatchObject({
    after: { dealId, dealUpdatedAt: createdAt, recipient, body: draft.body },
  })
  await expect(retry.handler(retryInput, approved(retryInput))).resolves.toMatchObject({ status: 'queued', dealId })
  expect(writes()[1].body).toEqual({ userChannelId, retryMessageId: messageId, deliveryFailureId, stopOnReplySince: expect.any(String) })
})

it('refuses changes to the deal binding and version on both initial sends and retries', async () => {
  setupRecords({ link: dealDelivery })
  const input = await preview({ ...draft, dealId })
  const { retryInput } = await delivery()
  const send = tool('send_email')
  const retry = tool('retry_email')
  for (const patch of [{ dealId: undefined }, { dealId: messageId }]) {
    await expect(send.handler({ ...input, ...patch }, approved(input))).rejects.toThrow()
    await expect(retry.handler({ ...retryInput, ...patch }, approved(retryInput))).rejects.toThrow('Stale')
  }
  setupRecords({ link: dealDelivery, deal: { ...openDeal, updatedAt: new Date('2026-07-03T11:00:00Z') } })
  await expect(send.handler(input, approved(input))).rejects.toThrow('Stale')
  await expect(retry.handler(retryInput, approved(retryInput))).rejects.toThrow('Stale')
  setupRecords()
  await expect(retry.handler(retryInput, approved(retryInput))).rejects.toThrow('Stale')
  expect(writes()).toHaveLength(0)
})

it.each([
  { reason: 'lost', deal: { ...openDeal, status: 'lost' } },
  { reason: 'won', deal: { ...openDeal, closureOutcome: 'won' } },
  { reason: 'closed', deal: { ...openDeal, closedAt: new Date(createdAt) } },
  { reason: 'another tenant', deal: { ...openDeal, tenantId: 'tenant-2' } },
  { reason: 'another organization', deal: { ...openDeal, organizationId: 'org-2' } },
  { reason: 'detached person', detached: true },
])('checks deal participation at preview, approval and dispatch for $reason', async (options) => {
  setupRecords({ link: dealDelivery })
  const input = await preview({ ...draft, dealId })
  const { retryInput } = await delivery()
  const send = tool('send_email')
  const retry = tool('retry_email')
  await send.loadBeforeRecord?.(input, context())
  await retry.loadBeforeRecord?.(retryInput, context())
  setupRecords({ ...options, link: dealDelivery })
  const blocked = { eligible: false, reasonCode: 'DEAL_UNAVAILABLE' }
  await expect(tool('check_outreach_eligibility').handler({ personId, userChannelId, dealId }, context())).resolves.toEqual(blocked)
  await expect(tool('preview_email').handler({ ...draft, dealId }, context())).resolves.toEqual(blocked)
  const status = await delivery()
  expect(status).toMatchObject({ retryable: false, reasonCode: 'DEAL_UNAVAILABLE' })
  expect(status).not.toHaveProperty('retryInput')
  await expect(send.loadBeforeRecord?.(input, context())).rejects.toThrow('DEAL_UNAVAILABLE')
  await expect(send.handler(input, approved(input))).rejects.toThrow('DEAL_UNAVAILABLE')
  await expect(retry.loadBeforeRecord?.(retryInput, context())).rejects.toThrow('DEAL_UNAVAILABLE')
  await expect(retry.handler(retryInput, approved(retryInput))).rejects.toThrow('DEAL_UNAVAILABLE')
  expect(writes()).toHaveLength(0)
})

it('requires deal visibility only for deal outreach, including retries with stored deal evidence', async () => {
  const personal = { ...context(), userFeatures: ['customers.people.view', 'customers.interactions.view', 'customers.email.compose'] }
  await expect(tool('preview_email').handler(draft, personal)).resolves.toMatchObject({ eligible: true })
  await expect(tool('preview_email').handler({ ...draft, dealId }, personal)).rejects.toMatchObject({ status: 403 })
  setupRecords({ link: dealDelivery })
  await expect(tool('get_email_delivery').handler({ personId, userChannelId, messageId }, personal)).rejects.toMatchObject({ status: 403 })
  const wildcard = { ...context(), userFeatures: ['customers.*'] }
  await expect(tool('preview_email').handler({ ...draft, dealId }, wildcard)).resolves.toMatchObject({ eligible: true })
  const input = await preview({ ...draft, dealId })
  const { retryInput } = await delivery()
  await expect(tool('send_email').handler(input, { ...approved(input), userFeatures: personal.userFeatures })).rejects.toMatchObject({ status: 403 })
  await expect(tool('retry_email').handler(retryInput, { ...approved(retryInput), userFeatures: personal.userFeatures })).rejects.toMatchObject({ status: 403 })
  expect(writes()).toHaveLength(0)
})

it.each(['customer_deal', 'customer_deal_person_link', 'status'])('fails closed when record access hides %s', async (target) => {
  setupRecords({ link: dealDelivery })
  const fixture = createRecordAccessFixture()
  if (target === 'status') fixture.setFieldLevels('customers:customer_deal', { status: 'hidden' })
  else fixture.setDecision(`customers:${target}`, { kind: 'deny', reason: 'restricted' })
  const ctx = context(fixture)
  await expect(tool('preview_email').handler({ ...draft, dealId }, ctx)).resolves.toEqual({
    eligible: false, reasonCode: 'DEAL_UNAVAILABLE',
  })
  const status = await tool('get_email_delivery').handler({ personId, userChannelId, messageId }, ctx)
  expect(status).toMatchObject({ retryable: false, reasonCode: 'DEAL_UNAVAILABLE' })
  expect(JSON.stringify(status)).not.toContain(dealId)
  expect(writes()).toHaveLength(0)
})

it('blocks retry after a reply, suppression, changed policy, delivery to others, or loss of sender ownership', async () => {
  const { retryInput } = await delivery()
  const retry = () => tool('retry_email').handler(retryInput, approved(retryInput))
  history([outbound, reply])
  await expect(retry()).rejects.toThrow('REPLY_RECEIVED')
  history([outbound])
  policy.mockResolvedValueOnce({ allowed: false, reasonCode: 'SUPPRESSED_CHANNEL', evaluatedAt: createdAt, decisionRefs: [] })
  await expect(retry()).rejects.toThrow('SUPPRESSED_CHANNEL')
  setupRecords({ link: { ...original, channelMetadata: { ...original.channelMetadata, outboundRequiredPolicyIds: [] } } })
  await expect(retry()).rejects.toThrow('unavailable')
  setupRecords({ participants: [participant, { ...participant, email: 'elsewhere@example.test', role: 'bcc' }] })
  await expect(retry()).rejects.toThrow('recipient')
  setupRecords({ sender: 'another-user' })
  await expect(retry()).rejects.toThrow('unavailable')
  expect(writes()).toHaveLength(0)
})

it.each(['sent', 'pending'] as const)('reconciles %s deliveries without offering a retry', async (status) => {
  setupRecords({ participants: [{ ...participant, deliveryStatus: status, sentAt: status === 'sent' ? new Date(createdAt) : null }] })
  const result = await delivery()
  expect(result).toMatchObject({ status, retryable: false })
  expect(result.retryInput).toBeUndefined()
  expect(writes()).toHaveLength(0)
})
