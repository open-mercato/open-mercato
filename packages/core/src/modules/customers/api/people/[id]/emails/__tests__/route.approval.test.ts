import { asValue, createContainer } from 'awilix'
import { z } from 'zod'
import { createAiApiOperationRunner } from '@open-mercato/shared/lib/ai/api-operation-runner'
import type { MutationGuardInput, MutationGuardResult } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { metadata, openApi, POST } from '../route'

const mockSend = jest.fn(async () => ({ ok: true, messageId: 'message', threadId: 'thread' }))
const mockValidate = jest.fn<Promise<MutationGuardResult>, [MutationGuardInput]>()
const mockAfter = jest.fn()
jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: () => [{
    id: 'test.email', targetEntity: 'customers.person', operations: ['update'],
    validate: mockValidate, afterSuccess: mockAfter,
  }],
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'communicationChannelsSendAsUser') return mockSend
      if (name === 'em') return { fork: () => ({}) }
      return null
    },
  }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => ({ organizationId: 'org-1' }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({
    tenantId: 'tenant-1', selectedId: 'org-1', filterIds: ['org-1'], allowedIds: ['org-1'],
  }),
}))

const personId = '44444444-4444-4444-8444-444444444444'
const userChannelId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa'
const dealId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const otherId = 'cccccccc-cccc-4ccc-accc-cccccccccccc'
const stopOnReplySince = '2026-01-01T10:00:00.000Z'
const draft = { userChannelId, to: ['reviewed@example.test'], subject: 'Demo', body: 'Hello', bodyFormat: 'text', dealId }
const retry = { userChannelId, retryMessageId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', deliveryFailureId: otherId }

function dispatch(body: Record<string, unknown>, approved = true) {
  const features = ['customers.people.view', 'customers.email.compose']
  const runner = createAiApiOperationRunner({
    tenantId: 'tenant-1', organizationId: 'org-1', userId: 'sender', userFeatures: features, isSuperAdmin: false,
    approvedPendingActionId: approved ? 'reviewed' : undefined,
    container: createContainer().register({
      organizationScopeService: asValue({ authorizeFeatureRead: async () => true }),
    }),
    tool: {
      name: 'retryMessageId' in body ? 'customers.retry_email' : 'customers.send_email',
      description: 'CRM email', requiredFeatures: features, inputSchema: z.object({}), isMutation: true,
      handler: async () => ({}),
    },
  }, {
    apiRoutes: [{
      moduleId: 'customers', path: metadata.path, kind: 'route-file', methods: ['POST'],
      load: async () => ({ metadata, openApi, POST }),
    }],
  })
  return runner.run({ method: 'POST', path: `/customers/people/${personId}/emails`, body })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockValidate.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true })
})

it.each([
  { to: ['changed@example.test'] }, { cc: ['changed@example.test'] }, { bcc: ['changed@example.test'] },
  { subject: 'Different' }, { body: 'Different' }, { bodyFormat: 'html' }, { visibility: 'shared' },
  { userChannelId: otherId }, { parentMessageId: otherId }, { inReplyTo: 'other' }, { references: ['other'] },
  { scheduledAt: '2027-01-01T10:00:00.000Z' }, { dealId: otherId }, { stopOnReplySince },
])('rejects a guard change to reviewed email fields %j', async (modifiedPayload) => {
  mockValidate.mockResolvedValueOnce({ ok: true, modifiedPayload, shouldRunAfterSuccess: true })
  await expect(dispatch(draft)).resolves.toMatchObject({ statusCode: 409, details: { code: 'stale_version' } })
  expect(mockSend).not.toHaveBeenCalled()
  expect(mockAfter).not.toHaveBeenCalled()
})

it.each([{ userChannelId: otherId }, { deliveryFailureId: dealId }, { retryMessageId: otherId }, { stopOnReplySince }])(
  'refuses a change to reviewed retry identifiers %j', async (modifiedPayload) => {
    mockValidate.mockResolvedValueOnce({ ok: true, modifiedPayload })
    await expect(dispatch(retry)).resolves.toMatchObject({ statusCode: 409 })
    expect(mockSend).not.toHaveBeenCalled()
  },
)

it('detects an in-place change to a reviewed recipient list', async () => {
  mockValidate.mockImplementationOnce(async ({ mutationPayload }) => {
    if (Array.isArray(mutationPayload?.to)) mutationPayload.to.push('extra@example.test')
    return { ok: true }
  })
  await expect(dispatch(draft)).resolves.toMatchObject({ statusCode: 409 })
  expect(mockSend).not.toHaveBeenCalled()
})

it('keeps the approved deal on delivery metadata and runs callbacks for unchanged payloads', async () => {
  mockValidate.mockResolvedValueOnce({ ok: true, modifiedPayload: { ...draft }, shouldRunAfterSuccess: true })
  await expect(dispatch({ ...draft, stopOnReplySince })).resolves.toMatchObject({ statusCode: 200 })
  expect(mockSend).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
    channelMetadata: { crmVisibility: 'private', crmPersonId: personId },
    policyContext: {
      version: 1, channel: 'email', personId, stopOnReplySince,
      objects: [{ entityModule: 'customers', entityType: 'deal', entityId: dealId }],
    },
  }))
  expect(mockAfter).toHaveBeenCalledTimes(1)
  await expect(dispatch({ ...retry, stopOnReplySince })).resolves.toMatchObject({ statusCode: 200 })
  expect(mockSend).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), expect.objectContaining({
    retryFailed: expect.objectContaining({ personId, stopOnReplySince }),
  }))
  expect(mockAfter).toHaveBeenCalledTimes(2)
})

it('preserves guard refusals and ordinary compose rewrites outside the approval path', async () => {
  mockValidate.mockResolvedValueOnce({ ok: false, status: 403, message: 'Blocked' })
  await expect(dispatch(draft)).resolves.toMatchObject({ statusCode: 403 })
  await expect(dispatch(draft, false)).resolves.toMatchObject({ statusCode: 422 })
  expect(mockSend).not.toHaveBeenCalled()
  mockValidate.mockResolvedValueOnce({ ok: true, modifiedPayload: { body: 'Updated' }, shouldRunAfterSuccess: true })
  const { dealId: _dealId, ...personal } = draft
  await expect(dispatch({ ...personal, stopOnReplySince }, false)).resolves.toMatchObject({ statusCode: 422 })
  await expect(dispatch(personal, false)).resolves.toMatchObject({ statusCode: 200 })
  expect(mockSend).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ body: { plain: 'Updated' } }))
  expect(mockAfter).toHaveBeenCalledTimes(1)
})
