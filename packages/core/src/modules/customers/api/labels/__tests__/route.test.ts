const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const selectedOrganizationId = '99999999-9999-4999-8999-999999999999'
const userId = '33333333-3333-4333-8333-333333333333'

const em = {
  fork: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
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
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
  resolveOrganizationScopeForRequest: jest.fn(async ({ selectedId }: { selectedId?: string }) => ({
    tenantId,
    selectedId: selectedId ?? selectedOrganizationId,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (emInstance: typeof em, entity: unknown, filters: unknown, opts?: Record<string, unknown>) => {
    const hasOpts = opts && Object.keys(opts).length > 0
    return hasOpts ? emInstance.find(entity, filters, opts) : emInstance.find(entity, filters)
  },
  findOneWithDecryption: (emInstance: typeof em, entity: unknown, filters: unknown, opts?: Record<string, unknown>) => {
    const hasOpts = opts && Object.keys(opts).length > 0
    return hasOpts ? emInstance.findOne(entity, filters, opts) : emInstance.findOne(entity, filters)
  },
}))

jest.mock('@open-mercato/shared/lib/http/readJsonSafe', () => ({
  readJsonSafe: async (req: Request, fallback: unknown) => {
    try { return await req.json() } catch { return fallback }
  },
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback: string) => fallback,
  })),
}))

import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { GET, POST, metadata } from '../route'

const resolveScope = jest.mocked(resolveOrganizationScopeForRequest)
const isFeatureRejected = jest.mocked(isSelectionRejectedByFeatureScope)
const rejectedSelectionScope = {
  tenantId,
  selectedId: selectedOrganizationId,
  filterIds: [selectedOrganizationId],
  allowedIds: [selectedOrganizationId],
  selectionRejected: true,
}

describe('customer labels route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    em.fork.mockReturnValue(em)
    em.find.mockResolvedValue([])
    em.findOne.mockResolvedValue(null)
    em.create.mockImplementation((_entity: unknown, payload: Record<string, unknown>) => ({
      id: '44444444-4444-4444-8444-444444444444',
      ...payload,
    }))
    em.flush.mockResolvedValue(undefined)
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    userHasAllFeaturesMock.mockResolvedValue(true)
    commandBusExecuteMock.mockResolvedValue({
      result: {
        labelId: '44444444-4444-4444-8444-444444444444',
        slug: 'test-label',
        label: 'Test label',
      },
      logEntry: null,
    })
  })

  afterEach(() => registerMutationGuards([]))

  it('rejects a label write before mutation guards or commands when the selection was rejected', async () => {
    resolveScope.mockResolvedValueOnce(rejectedSelectionScope)

    const response = await POST(new Request('http://localhost/api/customers/labels', {
      method: 'POST',
      body: JSON.stringify({ label: 'Test label' }),
    }))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('rejects label reads with 422 and clears the selected org cookie when the selection was rejected', async () => {
    resolveScope.mockResolvedValueOnce(rejectedSelectionScope)

    const response = await GET(new Request('http://localhost/api/customers/labels'))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(em.find).not.toHaveBeenCalled()
  })

  it('applies create guards before issuing the label creation command', async () => {
    registerMutationGuards([{
      moduleId: 'customers',
      guards: [{
        id: 'customers.test-label-create',
        targetEntity: 'customers.label',
        operations: ['create'],
        validate: async () => ({ ok: false, status: 423, body: { error: 'label creation blocked' } }),
      }],
    }])
    const response = await POST(new Request('http://localhost/api/customers/labels', {
      method: 'POST',
      body: JSON.stringify({ label: 'Test label' }),
    }))
    expect(response.status).toBe(423)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(expect.objectContaining({ operation: 'custom' }))
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('requires manage access for label creation', () => {
    expect(metadata.POST.requireFeatures).toEqual(['customers.people.manage'])
  })

  it('reports the committed label ID to registered after-success callbacks after creation', async () => {
    const afterSuccess = jest.fn()
    registerMutationGuards([{
      moduleId: 'customers',
      guards: [{
        id: 'customers.test-label-created',
        targetEntity: 'customers.label',
        operations: ['create'],
        validate: async () => ({ ok: true, shouldRunAfterSuccess: true }),
        afterSuccess,
      }],
    }])

    const response = await POST(new Request('http://localhost/api/customers/labels', {
      method: 'POST',
      body: JSON.stringify({ label: 'Test label', organizationId }),
    }))

    expect(response.status).toBe(201)
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId,
      resourceKind: 'customers.label',
      resourceId: '44444444-4444-4444-8444-444444444444',
      operation: 'create',
    }))
    expect(afterSuccess.mock.invocationCallOrder[0]).toBeGreaterThan(commandBusExecuteMock.mock.invocationCallOrder[0])
  })

  it('creates labels via the command bus using auth.sub as the actor id', async () => {
    const response = await POST(
      new Request('http://localhost/api/customers/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Test label', organizationId }),
      }),
    )

    expect(response.status).toBe(201)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'customers.labels.create',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId,
          organizationId,
          userId,
          slug: 'test-label',
          label: 'Test label',
        }),
      }),
    )
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.label',
        resourceId: organizationId,
        operation: 'custom',
      }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.label',
        resourceId: organizationId,
        operation: 'custom',
      }),
    )
  })

  it('reads labels for the requested organization when an explicit organization override is provided', async () => {
    const response = await GET(
      new Request(
        `http://localhost/api/customers/labels?entityId=55555555-5555-4555-8555-555555555555&organizationId=${organizationId}`,
      ),
    )

    expect(response.status).toBe(200)
    expect(em.find).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
      }),
      expect.any(Object),
    )
  })

  it('returns an empty label payload when label tables are not installed yet', async () => {
    em.find.mockRejectedValueOnce({
      code: '42P01',
      message: 'relation "customer_labels" does not exist',
    })

    const response = await GET(
      new Request('http://localhost/api/customers/labels?entityId=55555555-5555-4555-8555-555555555555'),
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ items: [], assignedIds: [] })
  })

  it('returns an actionable error when label tables are missing for writes', async () => {
    commandBusExecuteMock.mockRejectedValueOnce({
      code: '42P01',
      message: 'relation "customer_labels" does not exist',
    })

    const response = await POST(
      new Request('http://localhost/api/customers/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Test label' }),
      }),
    )

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Customer label tables are missing. Run yarn db:migrate.',
    })
  })

  it('rejects a punctuation-only label that cannot produce a slug with 400', async () => {
    const response = await POST(
      new Request('http://localhost/api/customers/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: "'", organizationId }),
      }),
    )

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Label must contain at least one letter or number' })
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('maps body validation failures to 400 instead of 500', async () => {
    const response = await POST(
      new Request('http://localhost/api/customers/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'x'.repeat(121), organizationId }),
      }),
    )

    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('Validation failed')
    expect(Array.isArray(body.details)).toBe(true)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('maps query validation failures to 400 instead of 500', async () => {
    const response = await GET(
      new Request('http://localhost/api/customers/labels?entityId=not-a-uuid'),
    )

    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('Validation failed')
  })

  it('still reports unexpected failures as 500', async () => {
    commandBusExecuteMock.mockRejectedValueOnce(new Error('boom'))

    const response = await POST(
      new Request('http://localhost/api/customers/labels', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ label: 'Test label', organizationId }),
      }),
    )

    expect(response.status).toBe(500)
  })

  it('rejects explicit organizationId query or body overrides outside the resolved feature scope with 403 (#13872)', async () => {
    resolveScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [selectedOrganizationId],
      selectionRejected: true,
    })
    const getRes = await GET(new Request(`http://localhost/api/customers/labels?organizationId=${organizationId}`))
    expect(getRes.status).toBe(403)
    expect(em.find).not.toHaveBeenCalled()

    resolveScope.mockResolvedValueOnce({
      tenantId,
      selectedId: null,
      filterIds: [],
      allowedIds: [selectedOrganizationId],
      selectionRejected: true,
    })
    isFeatureRejected.mockReturnValueOnce(true)
    const postRes = await POST(new Request('http://localhost/api/customers/labels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Cross org label', organizationId }),
    }))
    expect(postRes.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('preserves 422 organization_selection_invalid for unavailable body organizationId selections (#12791)', async () => {
    resolveScope.mockResolvedValueOnce({
      tenantId,
      selectedId: selectedOrganizationId,
      filterIds: [selectedOrganizationId],
      allowedIds: [selectedOrganizationId],
      selectionRejected: true,
    })
    isFeatureRejected.mockReturnValueOnce(false)
    const postRes = await POST(new Request('http://localhost/api/customers/labels', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Unavailable org label', organizationId }),
    }))
    expect(postRes.status).toBe(422)
    expect(await postRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})
