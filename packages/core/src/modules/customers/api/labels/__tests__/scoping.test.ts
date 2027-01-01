const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const selectedOrganizationId = '99999999-9999-4999-8999-999999999999'
const userId = '33333333-3333-4333-8333-333333333333'
const labelId = '44444444-4444-4444-8444-444444444444'
const entityId = '55555555-5555-4555-8555-555555555555'

const em = {
  fork: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  remove: jest.fn(),
  flush: jest.fn(),
}

const commandBusExecuteMock = jest.fn()
const commandBus = {
  execute: (...args: unknown[]) => commandBusExecuteMock(...args),
}

const userHasAllFeaturesMock = jest.fn()
const rbacService = {
  userHasAllFeatures: (...args: unknown[]) => userHasAllFeaturesMock(...args),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'em') return em
    if (name === 'commandBus') return commandBus
    if (name === 'rbacService') return rbacService
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: userId,
    tenantId,
    orgId: selectedOrganizationId,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  getSelectedOrganizationFromRequest: jest.fn(() => null),
  resolveOrganizationScopeForRequest: jest.fn(async ({ selectedId }: { selectedId?: string }) => ({
    tenantId,
    selectedId: selectedId ?? selectedOrganizationId,
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: any, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.find(entity, filters, opts),
  findOneWithDecryption: (emInstance: any, entity: unknown, filters: unknown, opts?: unknown) =>
    emInstance.findOne(entity, filters, opts),
}))

jest.mock('@open-mercato/shared/lib/http/readJsonSafe', () => ({
  readJsonSafe: async (req: Request, fallback: unknown) => {
    try { return await req.json() } catch { return fallback }
  },
}))

import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { POST as assignLabel, metadata as assignMetadata } from '../assign/route'
import { POST as unassignLabel, metadata as unassignMetadata } from '../unassign/route'

const getAuthFromRequestMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const apiKeyId = '88888888-8888-4888-8888-888888888888'
const apiKeyPrincipal = `api_key:${apiKeyId}`
const apiKeyCreatorId = '33333333-3333-4333-8333-333333333334'

function mockApiKeyAuth() {
  getAuthFromRequestMock.mockResolvedValueOnce({
    sub: apiKeyPrincipal,
    tenantId,
    orgId: organizationId,
    isApiKey: true,
    keyId: apiKeyId,
    userId: apiKeyCreatorId,
  })
}

function grantFeatureOnlyToApiKeyCreator() {
  userHasAllFeaturesMock.mockImplementation(async (principalId: unknown) => principalId === apiKeyCreatorId)
}

function grantFeatureOnlyToApiKey() {
  userHasAllFeaturesMock.mockImplementation(async (principalId: unknown) => principalId === apiKeyPrincipal)
}

describe('customer label route scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.fork.mockReturnValue(em)
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({
      id: '66666666-6666-4666-8666-666666666666',
      ...payload,
    }))
    em.flush.mockResolvedValue(undefined)
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    userHasAllFeaturesMock.mockResolvedValue(true)
    commandBusExecuteMock.mockResolvedValue({
      result: {
        assignmentId: '77777777-7777-4777-8777-777777777777',
        created: true,
        entityKind: 'person',
      },
      logEntry: null,
    })
  })

  it('requires authentication for label assignment writes', () => {
    expect(assignMetadata.POST.requireAuth).toBe(true)
    expect(unassignMetadata.POST.requireAuth).toBe(true)
    expect((assignMetadata.POST as { requireFeatures?: string[] }).requireFeatures).toBeUndefined()
    expect((unassignMetadata.POST as { requireFeatures?: string[] }).requireFeatures).toBeUndefined()
  })

  it.each([
    ['assign', assignLabel],
    ['unassign', unassignLabel],
  ] as const)('rejects %s before repository access when the selection was rejected', async (action, handler) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      tenantId,
      selectedId: selectedOrganizationId,
      filterIds: [selectedOrganizationId],
      allowedIds: [selectedOrganizationId],
      selectionRejected: true,
    })

    const response = await handler(new Request(`http://localhost/api/customers/labels/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ labelId, entityId }),
    }))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(em.findOne).not.toHaveBeenCalled()
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('assigns label with person resourceKind and checks customers.people.manage', async () => {
    em.findOne.mockResolvedValueOnce({ id: entityId, kind: 'person' })

    const response = await assignLabel(
      new Request('http://localhost/api/customers/labels/assign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ labelId, entityId, organizationId }),
      }),
    )

    expect(response.status).toBe(201)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      userId,
      ['customers.people.manage'],
      { tenantId, organizationId },
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'customers.labels.assign',
      expect.objectContaining({
        input: expect.objectContaining({
          labelId,
          entityId,
          tenantId,
          organizationId,
        }),
      }),
    )
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.person',
        resourceId: entityId,
        operation: 'custom',
      }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKind: 'customers.person',
      }),
    )
  })

  it('assigns label with company resourceKind and checks customers.companies.manage', async () => {
    em.findOne.mockResolvedValueOnce({ id: entityId, kind: 'company' })

    const response = await assignLabel(
      new Request('http://localhost/api/customers/labels/assign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ labelId, entityId, organizationId }),
      }),
    )

    expect(response.status).toBe(201)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      userId,
      ['customers.companies.manage'],
      { tenantId, organizationId },
    )
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKind: 'customers.company',
        resourceId: entityId,
      }),
    )
  })

  it('returns 403 when actor lacks the kind-appropriate manage feature', async () => {
    em.findOne.mockResolvedValueOnce({ id: entityId, kind: 'company' })
    userHasAllFeaturesMock.mockImplementation(async (_sub: unknown, features: string[]) =>
      features.includes('customers.people.manage'),
    )

    const response = await assignLabel(
      new Request('http://localhost/api/customers/labels/assign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ labelId, entityId, organizationId }),
      }),
    )

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
  })

  it.each([
    ['assign', assignLabel],
    ['unassign', unassignLabel],
  ] as const)('%s returns 403 before querying CustomerEntity when actor lacks both manage features', async (action, handler) => {
    userHasAllFeaturesMock.mockResolvedValue(false)

    const response = await handler(
      new Request(`http://localhost/api/customers/labels/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ labelId, entityId, organizationId }),
      }),
    )

    expect(response.status).toBe(403)
    expect(em.findOne).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
  })

  it('unassigns label with scoped mutation guard and kind-appropriate feature check', async () => {
    em.findOne.mockResolvedValueOnce({ id: entityId, kind: 'person' })

    const response = await unassignLabel(
      new Request('http://localhost/api/customers/labels/unassign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ labelId, entityId, organizationId }),
      }),
    )

    expect(response.status).toBe(200)
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      userId,
      ['customers.people.manage'],
      { tenantId, organizationId },
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'customers.labels.unassign',
      expect.objectContaining({
        input: expect.objectContaining({
          labelId,
          entityId,
          tenantId,
          organizationId,
        }),
      }),
    )
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.person',
        resourceId: entityId,
        operation: 'custom',
      }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalled()
  })

  it('unassign returns 403 when actor lacks the kind-appropriate manage feature', async () => {
    em.findOne.mockResolvedValueOnce({ id: entityId, kind: 'company' })
    userHasAllFeaturesMock.mockImplementation(async (_sub: unknown, features: string[]) =>
      features.includes('customers.people.manage'),
    )

    const response = await unassignLabel(
      new Request('http://localhost/api/customers/labels/unassign', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ labelId, entityId, organizationId }),
      }),
    )

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
  })

  describe('API key principals', () => {
    it.each([
      ['assign', assignLabel, 'http://localhost/api/customers/labels/assign', 'person', 'customers.people.manage'],
      ['unassign', unassignLabel, 'http://localhost/api/customers/labels/unassign', 'company', 'customers.companies.manage'],
    ] as const)(
      '%s returns 403 when the key lacks the feature even though its creator holds it',
      async (_name, handler, url, kind, requiredFeature) => {
        mockApiKeyAuth()
        grantFeatureOnlyToApiKeyCreator()
        em.findOne.mockResolvedValueOnce({ id: entityId, kind })

        const response = await handler(
          new Request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ labelId, entityId, organizationId }),
          }),
        )

        expect(response.status).toBe(403)
        expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
          apiKeyPrincipal,
          [requiredFeature],
          { tenantId, organizationId },
        )
        expect(userHasAllFeaturesMock).not.toHaveBeenCalledWith(apiKeyCreatorId, expect.anything(), expect.anything())
        expect(em.findOne).not.toHaveBeenCalled()
        expect(commandBusExecuteMock).not.toHaveBeenCalled()
        expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      },
    )

    it.each([
      ['assign', assignLabel, 'http://localhost/api/customers/labels/assign', 'person', 'customers.people.manage', 'customers.person', 'customers.labels.assign', 201],
      ['unassign', unassignLabel, 'http://localhost/api/customers/labels/unassign', 'company', 'customers.companies.manage', 'customers.company', 'customers.labels.unassign', 200],
    ] as const)(
      '%s succeeds when only the key itself holds the feature and keeps the creator as actor',
      async (_name, handler, url, kind, requiredFeature, resourceKind, commandId, expectedStatus) => {
        mockApiKeyAuth()
        grantFeatureOnlyToApiKey()
        em.findOne.mockResolvedValueOnce({ id: entityId, kind })

        const response = await handler(
          new Request(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ labelId, entityId, organizationId }),
          }),
        )

        expect(response.status).toBe(expectedStatus)
        expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
          apiKeyPrincipal,
          [requiredFeature],
          { tenantId, organizationId },
        )
        expect(userHasAllFeaturesMock).not.toHaveBeenCalledWith(apiKeyCreatorId, expect.anything(), expect.anything())
        expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
          expect.objectContaining({ userId: apiKeyCreatorId, resourceKind }),
        )
        expect(commandBusExecuteMock).toHaveBeenCalledWith(commandId, expect.anything())
      },
    )
  })
})
