/** @jest-environment node */
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import type { MutationGuardInput } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
const mockAfterSuccess = jest.fn(async () => {})
let mockRewrite: Record<string, unknown> | undefined
const mockGuard = jest.fn(async (input: MutationGuardInput) => ({
  ok: true,
  modifiedPayload: mockRewrite ? { ...input.mutationPayload, ...mockRewrite } : undefined,
  shouldRunAfterSuccess: true,
}))
const mockSend = jest.fn(async () => ({ ok: true, messageId: 'message', threadId: 'thread' }))
const mockExecute = jest.fn(async () => ({ result: { shareId: 'share', changed: true } }))
const mockEmit = jest.fn(async (..._args: unknown[]) => {})
const mockLog = jest.fn(async (..._args: unknown[]) => {})
const mockFind = jest.fn()
const mockParentVisible = jest.fn(async (..._args: unknown[]) => true)
const mockPersistMetadata = jest.fn(async (..._args: unknown[]) => ({ updatedAt: new Date() }))
const mockEm = {
  fork: () => mockEm,
  begin: jest.fn(), commit: jest.fn(), rollback: jest.fn(), flush: jest.fn(), persist: jest.fn(),
  find: jest.fn(async () => []), findOne: jest.fn(async () => null),
  create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
}
const mockContainer = { resolve: (key: string) => {
  if (key === 'em') return mockEm
  if (key === 'commandBus') return { execute: mockExecute }
  if (key === 'eventBus') return { emitEvent: mockEmit }
  if (key === 'communicationChannelsSendAsUser') return mockSend
  if (key === 'rbacService') return { userHasAllFeatures: async () => true }
  return null
} }
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => ({ sub: 'user', tenantId: 'tenant', orgId: 'org' }) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => mockContainer }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: (...args: unknown[]) => mockFind(...args), findWithDecryption: async () => [] }))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ tenantId: 'tenant', selectedId: 'org', allowedIds: ['org'], filterIds: ['org'] }),
  resolveAuthorizedOrganizationIdForRequest: async () => 'org',
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/data/engine', () => ({
  isOrmBackedSystemEntityId: (_em: unknown, entityId: string) => entityId === 'test:system',
  SYSTEM_ENTITY_RECORDS_BLOCKED_CODE: 'SYSTEM_ENTITY_RECORDS_BLOCKED',
}))
jest.mock('@open-mercato/shared/lib/query/engine', () => ({ ENTITY_ID_PATTERN: /^[a-z0-9_]+:[a-z0-9_]+$/ }))
jest.mock('@open-mercato/shared/lib/indexers/status-log', () => ({ recordIndexerLog: (...args: unknown[]) => mockLog(...args) }))
jest.mock('@open-mercato/core/modules/customers/events', () => ({ emitCustomersEvent: (...args: unknown[]) => mockEmit(...args) }))
jest.mock('@open-mercato/core/modules/customers/lib/conversationShares', () => ({ listGrantsForViewerOnPerson: async () => [], listSharedChannelIds: async () => [] }))
jest.mock('@open-mercato/core/modules/customers/lib/personEmailThreads', () => ({ isMessageOnPersonEmailHistory: (...args: unknown[]) => mockParentVisible(...args) }))
jest.mock('@open-mercato/core/modules/customers/lib/personDetailCacheTags', () => ({ invalidatePersonDetailCache: jest.fn() }))
jest.mock('@open-mercato/shared/lib/access/route', () => ({ resolveRouteRecordReadGuard: () => ({ canRead: async () => true }) }))
jest.mock('@open-mercato/core/modules/entities/lib/custom-entity-metadata', () => ({ persistCustomEntityMetadata: (...args: unknown[]) => mockPersistMetadata(...args), invalidateCustomEntityNavigation: jest.fn() }))
jest.mock('@open-mercato/core/modules/entities/lib/definitions-version', () => ({ resolveEntityDefinitionsVersion: async () => null }))
jest.mock('@open-mercato/core/modules/entities/api/definitions.cache', () => ({ invalidateDefinitionsCache: jest.fn() }))

import { POST as compose } from '../modules/customers/api/people/[id]/emails/route'
import { PUT as share } from '../modules/customers/api/people/[id]/email-share/route'
import { PATCH as visibility } from '../modules/customers/api/interactions/[id]/visibility/route'
import { POST as purge } from '../modules/query_index/api/purge'
import { POST as batch } from '../modules/entities/api/definitions.batch'

const recordId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const context = { params: { id: recordId } }
const request = (body: unknown, method = 'POST') => new Request('http://localhost/api/test', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const email = { userChannelId: recordId, to: ['original@example.com'], subject: 'Original', body: 'Original', visibility: 'shared' }

afterEach(() => registerMutationGuards([]))

beforeEach(() => {
  jest.clearAllMocks()
  registerMutationGuards([{ moduleId: 'regression', guards: [{
    id: 'regression.custom-route', targetEntity: '*', operations: ['create', 'update', 'delete'],
    validate: mockGuard, afterSuccess: mockAfterSuccess,
  }] }])
  mockRewrite = undefined
  mockFind.mockResolvedValue({ id: recordId, organizationId: 'org', authorUserId: 'user', visibility: 'private' })
  mockParentVisible.mockResolvedValue(true)
})

it('passes complete compose input and sends rewritten recipients, content and visibility', async () => {
  mockRewrite = { to: ['policy@example.com'], subject: 'Policy', body: 'Sanitized', visibility: 'private' }
  expect((await compose(request(email), context)).status).toBe(200)
  expect(mockGuard).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: expect.objectContaining(email) }))
  expect(mockSend).toHaveBeenCalledWith(mockContainer, expect.anything(), expect.objectContaining({ to: ['policy@example.com'], subject: 'Policy', body: { html: 'Sanitized' }, channelMetadata: { crmVisibility: 'private', crmPersonId: recordId } }))
  expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
})

it('rejects invalid compose rewrites without sending or firing callbacks', async () => {
  mockRewrite = { to: [] }
  expect((await compose(request(email), context)).status).toBe(422)
  expect(mockSend).not.toHaveBeenCalled()
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('checks visibility of a guard-rewritten reply parent before sending', async () => {
  mockRewrite = { parentMessageId: recordId }
  mockParentVisible.mockResolvedValue(false)
  expect((await compose(request(email), context)).status).toBe(404)
  expect(mockParentVisible).toHaveBeenCalledWith(mockEm, expect.objectContaining({ messageId: recordId }))
  expect(mockSend).not.toHaveBeenCalled()
})

it('uses rewritten sharing state in the command, keeping scope from auth', async () => {
  mockRewrite = { shared: false }
  expect((await share(request({ shared: true }, 'PUT'), context)).status).toBe(200)
  expect(mockGuard).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: { shared: true } }))
  expect(mockExecute).toHaveBeenCalledWith('customers.email_conversation_shares.set', expect.objectContaining({ input: expect.objectContaining({ shared: false, tenantId: 'tenant', organizationId: 'org', personEntityId: recordId }) }))
})

it('rejects invalid sharing state before command execution', async () => {
  mockRewrite = { shared: 'invalid' }
  expect((await share(request({ shared: true }, 'PUT'), context)).status).toBe(422)
  expect(mockExecute).not.toHaveBeenCalled()
})

it('uses rewritten visibility for no-op detection', async () => {
  mockRewrite = { visibility: 'private' }
  const response = await visibility(request({ visibility: 'shared' }, 'PATCH'), context)
  expect(await response.json()).toEqual({ ok: true, changed: false })
  expect(mockGuard).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: { visibility: 'shared' } }))
  expect(mockExecute).not.toHaveBeenCalled()
})

it('uses rewritten visibility in the command and audit event', async () => {
  mockFind.mockResolvedValue({ id: recordId, organizationId: 'org', authorUserId: 'user', visibility: 'shared' })
  mockRewrite = { visibility: 'private' }
  expect((await visibility(request({ visibility: 'shared' }, 'PATCH'), context)).status).toBe(200)
  expect(mockExecute).toHaveBeenCalledWith('customers.interactions.update', expect.objectContaining({ input: { id: recordId, visibility: 'private' } }))
  expect(mockEmit).toHaveBeenCalledWith('customers.email.visibility_changed', expect.objectContaining({ nextVisibility: 'private', previousVisibility: 'shared' }))
})

it('rejects invalid visibility rewrites', async () => {
  mockRewrite = { visibility: 'invalid' }
  expect((await visibility(request({ visibility: 'shared' }, 'PATCH'), context)).status).toBe(422)
  expect(mockExecute).not.toHaveBeenCalled()
})

it('queues the transformed purge target after reauthorization and runs only its callbacks', async () => {
  mockRewrite = { entityType: 'customers:company', tenantId: 'other' }
  expect((await purge(request({ entityType: 'customers:person' }))).status).toBe(200)
  expect(mockGuard.mock.calls.map(([input]) => input.resourceId)).toEqual(['customers:person', 'customers:company'])
  expect(mockEmit).toHaveBeenCalledWith('query_index.purge', { entityType: 'customers:company', tenantId: 'tenant', organizationId: 'org' }, expect.anything())
  expect(mockAfterSuccess).toHaveBeenCalledTimes(1)
  expect(mockAfterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: 'customers:company' }))
})

it('rejects invalid purge targets without emitting', async () => {
  mockRewrite = { entityType: '' }
  const response = await purge(request({ entityType: 'customers:person' }))
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: 'query_index.errors.missingEntityType' })
  expect(mockEmit).not.toHaveBeenCalled()
})

it('rejects provided-invalid numeric purge targets with localized validation copy and no side effects', async () => {
  mockRewrite = { entityType: 42 }
  const response = await purge(request({ entityType: 'customers:person' }))
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: 'query_index.errors.invalidEntityType' })
  expect(mockEmit).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it.each([undefined, null])('keeps missing purge target copy for a guarded %p value without side effects', async (entityType) => {
  mockRewrite = { entityType }
  const response = await purge(request({ entityType: 'customers:person' }))
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: 'query_index.errors.missingEntityType' })
  expect(mockEmit).not.toHaveBeenCalled()
  expect(mockLog).not.toHaveBeenCalled()
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('translates invalid batch rewrites and preserves field errors', async () => {
  mockRewrite = { definitions: null }
  const response = await batch(request({ entityId: 'test:entity', definitions: [] }))
  expect(response.status).toBe(400)
  expect(await response.json()).toMatchObject({
    error: 'entities.userEntities.edit.errors.validationFailed',
    details: { fieldErrors: { definitions: expect.any(Array) } },
  })
  expect(mockEm.begin).not.toHaveBeenCalled()
})

it('translates guard-added system metadata errors without changing the code or target', async () => {
  mockRewrite = { entityMetadata: { label: 'System' } }
  const response = await batch(request({ entityId: 'test:system', definitions: [] }))
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({
    error: 'entities.userEntities.edit.errors.systemEntityRegistration',
    code: 'SYSTEM_ENTITY_RECORDS_BLOCKED',
    entityId: 'test:system',
  })
  expect(mockEm.begin).not.toHaveBeenCalled()
})

it('persists transformed batch metadata and retains the entity and scope', async () => {
  mockRewrite = { accessRestricted: true, entityId: 'other:entity' }
  expect((await batch(request({ entityId: 'test:entity', entityMetadata: { label: 'Test', accessRestricted: false }, definitions: [] }))).status).toBe(200)
  expect(mockPersistMetadata).toHaveBeenCalledWith(mockEm, mockContainer, { entityId: 'test:entity', tenantId: 'tenant', organizationId: 'org' }, null, expect.objectContaining({ entityId: 'test:entity', accessRestricted: true }), true)
})

it('rolls back invalid batch metadata rewrites before persistence', async () => {
  mockRewrite = { accessRestricted: 'invalid' }
  expect((await batch(request({ entityId: 'test:entity', entityMetadata: { label: 'Test' }, definitions: [] }))).status).toBe(400)
  expect(mockEm.rollback).toHaveBeenCalled()
  expect(mockPersistMetadata).not.toHaveBeenCalled()
  expect(mockAfterSuccess).not.toHaveBeenCalled()
})

it('gives batch guards complete definitions and persists their rewritten fields', async () => {
  mockRewrite = { definitions: [{ key: 'policy', kind: 'boolean' }] }
  expect((await batch(request({ entityId: 'test:entity', definitions: [{ key: 'original', kind: 'text' }] }))).status).toBe(200)
  expect(mockGuard).toHaveBeenCalledWith(expect.objectContaining({ mutationPayload: expect.objectContaining({ definitions: [{ key: 'original', kind: 'text' }] }) }))
  expect(mockEm.persist).toHaveBeenCalledWith(expect.objectContaining({ key: 'policy', kind: 'boolean' }))
})

it('keeps unspecified metadata restriction implicit when guards do not change it', async () => {
  expect((await batch(request({ entityId: 'test:entity', entityMetadata: { label: 'Test' }, definitions: [] }))).status).toBe(200)
  expect(mockPersistMetadata).toHaveBeenCalledWith(mockEm, mockContainer, expect.anything(), null, expect.anything(), false)
})

it.each([undefined, { entityType: 'customers:person', tenantId: 'other' }])('keeps purge guard, event and callback identity aligned for %p', async (rewrite) => {
  mockRewrite = rewrite
  expect((await purge(request({ entityType: 'customers:person' }))).status).toBe(200)
  expect(mockGuard).toHaveBeenCalledWith(expect.objectContaining({ resourceKind: 'query_index', resourceId: 'customers:person' }))
  expect(mockEmit).toHaveBeenCalledWith('query_index.purge', { entityType: 'customers:person', tenantId: 'tenant', organizationId: 'org' }, expect.anything())
  expect(mockAfterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceKind: 'query_index', resourceId: 'customers:person', tenantId: 'tenant', organizationId: 'org' }))
})
