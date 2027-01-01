const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const tagId = '44444444-4444-4444-8444-444444444444'
const resourceId = '55555555-5555-4555-8555-555555555555'
const assignmentId = '66666666-6666-4666-8666-666666666666'

const commandBusExecuteMock = jest.fn()
const commandBus = {
  execute: (...args: unknown[]) => commandBusExecuteMock(...args),
}

const container = {
  dispose: jest.fn(),
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'commandBus') return commandBus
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
    orgId: organizationId,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId,
    selectedId: organizationId,
    filterIds: [organizationId],
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { POST as assignResourceTag } from '../assign/route'
import { POST as unassignResourceTag } from '../unassign/route'

function buildTagRequest(path: string) {
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-om-test-lock': 'expected-version',
    },
    body: JSON.stringify({ tagId, resourceId }),
  })
}

describe('resources resource tag assignment routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mutationGuard.validateMutation.mockResolvedValue({
      ok: true,
      shouldRunAfterSuccess: true,
      metadata: { lockToken: 'guard-token' },
    })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    commandBusExecuteMock.mockResolvedValue({
      result: { assignmentId },
      logEntry: null,
    })
  })

  it.each([assignResourceTag, unassignResourceTag])('honors a selected organization and a null organization filter', async (post) => {
    const selectedId = '77777777-7777-4777-8777-777777777777'
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      selectedId, tenantId, filterIds: null, allowedIds: [selectedId, organizationId],
    })
    const response = await post(buildTagRequest('/api/resources/resources/tags/assign'))
    expect(response.ok).toBe(true)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      input: expect.objectContaining({ organizationId: selectedId }),
      ctx: expect.objectContaining({ selectedOrganizationId: selectedId, organizationIds: null }),
    }))
    expect(container.dispose).toHaveBeenCalledTimes(1)
  })

  it('fails a rejected selection before dispatch', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValueOnce({
      selectedId: null, tenantId, filterIds: null, allowedIds: null, selectionRejected: true,
    })
    const response = await assignResourceTag(buildTagRequest('/api/resources/resources/tags/assign'))
    expect(response.status).toBe(422)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('treats malformed JSON as a bad request', async () => {
    const request = new Request('http://localhost/api/resources/resources/tags/assign', { method: 'POST', body: '{' })
    expect((await assignResourceTag(request)).status).toBe(400)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('blocks resource tag assignment before executing the command when the mutation guard rejects it', async () => {
    mutationGuard.validateMutation.mockResolvedValueOnce({
      ok: false,
      status: 409,
      body: { error: 'Resource is locked' },
    })

    const response = await assignResourceTag(buildTagRequest('/api/resources/resources/tags/assign'))

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({ error: 'Resource is locked' })
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'resources.resourceTagAssignment',
        resourceId,
        operation: 'custom',
        requestMethod: 'POST',
        mutationPayload: expect.objectContaining({
          tenantId,
          organizationId,
          tagId,
          resourceId,
        }),
      }),
    )
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('runs the mutation guard after-success hook after resource tag unassignment succeeds', async () => {
    const response = await unassignResourceTag(buildTagRequest('/api/resources/resources/tags/unassign'))

    expect(response.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith(
      'resources.resourceTags.unassign',
      expect.objectContaining({
        input: expect.objectContaining({
          tenantId,
          organizationId,
          tagId,
          resourceId,
        }),
      }),
    )
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'resources.resourceTagAssignment',
        resourceId,
        operation: 'custom',
        requestMethod: 'POST',
        metadata: { lockToken: 'guard-token' },
      }),
    )
  })
  it('surfaces the status and body of an interceptor rejection that carries one', async () => {
    commandBusExecuteMock.mockRejectedValueOnce(
      new CommandInterceptorError('Tagging blocked by policy', {
        status: 422,
        body: { error: 'Tagging blocked by policy', policy: 'tag-freeze' },
      }),
    )

    const response = await assignResourceTag(buildTagRequest('/api/resources/resources/tags/assign'))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'Tagging blocked by policy',
      policy: 'tag-freeze',
    })
  })

  it('returns a generic 500 when an interceptor rejection carries no status', async () => {
    commandBusExecuteMock.mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))

    const response = await assignResourceTag(buildTagRequest('/api/resources/resources/tags/assign'))

    expect(response.status).toBe(500)
    await expect(response.json()).resolves.toEqual({ error: 'Failed to update tags.' })
  })
})
