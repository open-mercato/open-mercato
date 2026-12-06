const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'

const em = {}
const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const commandBusExecuteMock = jest.fn()
const readFreeMailDomainOverridesMock = jest.fn()
const resolveOrganizationScopeMock = jest.fn()
const createRequestContainerMock = jest.fn()

const commandBus = { execute: commandBusExecuteMock }
const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'crudMutationGuardService') return mutationGuard
    if (token === 'em') return em
    if (token === 'commandBus') return commandBus
    return {}
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('../../../../lib/freeMailDomainSettingsStore', () => ({
  readFreeMailDomainOverrides: (...args: unknown[]) => readFreeMailDomainOverridesMock(...args),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { DEFAULT_FREE_MAIL_DOMAINS } from '../../../../lib/freeMailDomains'
import { GET, PUT, metadata, openApi } from '../route'

const auth = { sub: userId, tenantId, orgId: organizationId }
const url = 'http://localhost/api/customers/settings/free-mail-domains'

function putRequest(body: unknown) {
  return new Request(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('customers free-mail domains settings route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createRequestContainerMock.mockResolvedValue(container)
    resolveOrganizationScopeMock.mockResolvedValue({ selectedId: organizationId, filterIds: [organizationId] })
    readFreeMailDomainOverridesMock.mockResolvedValue(null)
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: null })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
  })

  it('declares feature guards and OpenAPI for both methods', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['customers.settings.manage'] })
    expect(metadata.PUT).toEqual({ requireAuth: true, requireFeatures: ['customers.settings.manage'] })
    expect(Object.keys(openApi.methods)).toEqual(['GET', 'PUT'])
  })

  it('returns defaults only with a null version when nothing is stored', async () => {
    const response = await GET(new Request(url), { auth })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.defaults).toEqual([...DEFAULT_FREE_MAIL_DOMAINS])
    expect(body.additional).toEqual([])
    expect(body.excluded).toEqual([])
    expect(body.updatedAt).toBeNull()
    expect(body.effective).toEqual([...DEFAULT_FREE_MAIL_DOMAINS].sort())
    expect(createRequestContainerMock).toHaveBeenCalledTimes(1)
  })

  it('returns the effective list with additions and exclusions applied', async () => {
    readFreeMailDomainOverridesMock.mockResolvedValue({
      additional: ['example-mail.test'],
      excluded: ['wp.pl'],
      updatedAt: '2026-12-01T10:00:00.000Z',
    })

    const body = await (await GET(new Request(url), { auth })).json()

    expect(body.effective).toContain('example-mail.test')
    expect(body.effective).not.toContain('wp.pl')
    expect(body.effective).toEqual([...body.effective].sort())
    expect(body.updatedAt).toBe('2026-12-01T10:00:00.000Z')
    expect(readFreeMailDomainOverridesMock).toHaveBeenCalledWith(em, { tenantId, organizationId })
  })

  it('answers organization_scope_required when no organization resolves', async () => {
    resolveOrganizationScopeMock.mockResolvedValue({ selectedId: null, filterIds: null })

    const response = await GET(new Request(url), { auth: { sub: userId, tenantId, orgId: null } })

    expect(response.status).toBe(400)
    expect((await response.json()).code).toBe('organization_scope_required')
  })

  it('answers 401 without a dispatcher auth context', async () => {
    const response = await GET(new Request(url))
    expect(response.status).toBe(401)
    expect(createRequestContainerMock).not.toHaveBeenCalled()
  })

  it('runs mutation guards, executes the command and returns the GET shape', async () => {
    commandBusExecuteMock.mockResolvedValue({
      result: {
        tenantId,
        organizationId,
        overrides: { additional: ['example-mail.test'], excluded: ['wp.pl'], updatedAt: '2026-12-02T10:00:00.000Z' },
      },
    })

    const response = await PUT(putRequest({ additional: ['Example-Mail.test'], excluded: ['wp.pl'] }), { auth })

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.additional).toEqual(['example-mail.test'])
    expect(body.updatedAt).toBe('2026-12-02T10:00:00.000Z')
    expect(body.effective).not.toContain('wp.pl')
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId,
      userId,
      resourceKind: 'customers.settings',
      resourceId: organizationId,
      operation: 'update',
    }))
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'customers.settings.save_free_mail_domains',
      expect.objectContaining({
        input: { tenantId, organizationId, additional: ['Example-Mail.test'], excluded: ['wp.pl'] },
      }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalled()
  })

  it('rejects scope fields and unknown keys in the body', async () => {
    const response = await PUT(
      putRequest({ additional: [], excluded: [], organizationId: '44444444-4444-4444-8444-444444444444' }),
      { auth },
    )

    expect(response.status).toBe(400)
    expect((await response.json()).fieldErrors).toEqual({ body: 'Validation failed' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('reports a missing list as a generic validation error, not a domain error', async () => {
    const response = await PUT(putRequest({ additional: [] }), { auth })

    expect(response.status).toBe(400)
    expect((await response.json()).fieldErrors).toEqual({ excluded: 'Validation failed' })
  })

  it('rejects a domain longer than 253 characters as an invalid domain', async () => {
    const response = await PUT(putRequest({ additional: [`${'a'.repeat(250)}.test`], excluded: [] }), { auth })

    expect(response.status).toBe(400)
    expect((await response.json()).fieldErrors).toEqual({ 'additional.0': 'Enter a valid domain name, for example example.com' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('answers 500 with the settings-specific message on unexpected failures', async () => {
    readFreeMailDomainOverridesMock.mockRejectedValueOnce(new Error('db down'))
    const getResponse = await GET(new Request(url), { auth })
    expect(getResponse.status).toBe(500)
    expect((await getResponse.json()).error).toBe('Failed to load free-mail domain settings')

    commandBusExecuteMock.mockRejectedValueOnce(new Error('db down'))
    const putResponse = await PUT(putRequest({ additional: [], excluded: [] }), { auth })
    expect(putResponse.status).toBe(500)
    expect((await putResponse.json()).error).toBe('Failed to save free-mail domain settings')
  })

  it('translates an oversized list into a field error', async () => {
    const response = await PUT(
      putRequest({ additional: Array.from({ length: 501 }, (_, index) => `d${index}.example.test`), excluded: [] }),
      { auth },
    )
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.fieldErrors).toEqual({ additional: 'Up to 500 domains are allowed' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('passes command conflicts and field errors through unchanged', async () => {
    const conflict = {
      error: 'Record was modified by someone else',
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: '2026-12-02T10:00:00.000Z',
      expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
    }
    commandBusExecuteMock.mockRejectedValueOnce(new CrudHttpError(409, conflict))

    const conflictResponse = await PUT(putRequest({ additional: [], excluded: [] }), { auth })
    expect(conflictResponse.status).toBe(409)
    expect(await conflictResponse.json()).toEqual(conflict)

    const fieldErrors = { error: 'Validation failed', fieldErrors: { 'additional.0': 'invalid' } }
    commandBusExecuteMock.mockRejectedValueOnce(new CrudHttpError(400, fieldErrors))
    const invalidResponse = await PUT(putRequest({ additional: ['nope'], excluded: [] }), { auth })
    expect(invalidResponse.status).toBe(400)
    expect(await invalidResponse.json()).toEqual(fieldErrors)
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('returns the guard response when a mutation guard blocks the save', async () => {
    mutationGuard.validateMutation.mockResolvedValue({ ok: false, status: 423, body: { error: 'Locked' } })

    const response = await PUT(putRequest({ additional: [], excluded: [] }), { auth })

    expect(response.status).toBe(423)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})
