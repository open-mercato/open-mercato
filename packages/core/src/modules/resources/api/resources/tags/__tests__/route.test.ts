const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '11111111-1111-4111-8111-999999999999'
const organizationId = '22222222-2222-4222-8222-222222222222'
const homeOrganizationId = '22222222-2222-4222-8222-111111111111'
const otherOrganizationId = '22222222-2222-4222-8222-333333333333'
const userId = '33333333-3333-4333-8333-333333333333'
const tagId = '44444444-4444-4444-8444-444444444444'
const resourceId = '55555555-5555-4555-8555-555555555555'
const assignmentId = '66666666-6666-4666-8666-666666666666'

const commandBusExecuteMock = jest.fn()
const commandBus = {
  execute: (...args: unknown[]) => commandBusExecuteMock(...args),
}

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') return mutationGuard
    if (name === 'commandBus') return commandBus
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const getAuthFromRequestMock = jest.fn()
const resolveOrganizationScopeForRequestMock = jest.fn()
const isSelectionRejectedByFeatureScopeMock = jest.fn(() => false)

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequestMock(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => isSelectionRejectedByFeatureScopeMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { POST as assignResourceTag } from '../assign/route'
import { POST as unassignResourceTag } from '../unassign/route'

function buildTagRequest(
  path: string,
  options?: { body?: Record<string, unknown>; cookie?: string },
) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-om-test-lock': 'expected-version',
  }
  if (options?.cookie) {
    headers.cookie = options.cookie
  }
  return new Request(`http://localhost${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(options?.body ?? { tagId, resourceId }),
  })
}

describe('resources resource tag assignment routes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    isSelectionRejectedByFeatureScopeMock.mockReturnValue(false)
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: organizationId,
    })
    resolveOrganizationScopeForRequestMock.mockResolvedValue({
      tenantId,
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
    })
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

  it('keeps the generic 400 when an interceptor rejection carries no status', async () => {
    commandBusExecuteMock.mockRejectedValueOnce(new CommandInterceptorError('Blocked without a status'))

    const response = await assignResourceTag(buildTagRequest('/api/resources/resources/tags/assign'))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'Failed to update tags.' })
  })

  describe.each([
    {
      label: 'assign',
      handler: assignResourceTag,
      path: '/api/resources/resources/tags/assign',
      commandId: 'resources.resourceTags.assign',
      okStatus: 201,
    },
    {
      label: 'unassign',
      handler: unassignResourceTag,
      path: '/api/resources/resources/tags/unassign',
      commandId: 'resources.resourceTags.unassign',
      okStatus: 200,
    },
  ])('authorized organization scope enforcement ($label)', ({ handler, path, commandId, okStatus }) => {
    it('scopes mutation and ctx.auth.orgId to the authorized selected organization instead of raw home auth.orgId', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: userId,
        tenantId,
        orgId: homeOrganizationId,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: organizationId,
        filterIds: [organizationId],
        allowedIds: [organizationId],
      })

      const response = await handler(
        buildTagRequest(path, { cookie: `om_selected_org=${organizationId}` }),
      )

      expect(response.status).toBe(okStatus)
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        commandId,
        expect.objectContaining({
          input: expect.objectContaining({
            tenantId,
            organizationId,
            tagId,
            resourceId,
          }),
          ctx: expect.objectContaining({
            selectedOrganizationId: organizationId,
            organizationIds: [organizationId],
            auth: expect.objectContaining({
              tenantId,
              orgId: organizationId,
            }),
          }),
        }),
      )
    })

    it('rejects __all__ selection with 400 organization_scope_required instead of falling back to auth.orgId', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: userId,
        tenantId,
        orgId: homeOrganizationId,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [homeOrganizationId, organizationId],
        allowedIds: [homeOrganizationId, organizationId],
      })

      const response = await handler(
        buildTagRequest(path, { cookie: 'om_selected_org=__all__' }),
      )

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ code: 'organization_scope_required' }),
      )
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects explicit __all__ cookie with 400 organization_scope_required even when resolveOrganizationScope falls back selectedId to home org for restricted multi-org users', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: userId,
        tenantId,
        orgId: homeOrganizationId,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: homeOrganizationId,
        filterIds: [homeOrganizationId],
        allowedIds: [homeOrganizationId, organizationId],
      })

      const response = await handler(
        buildTagRequest(path, { cookie: 'om_selected_org=__all__' }),
      )

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ code: 'organization_scope_required' }),
      )
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects superadmin explicit __all__ selection with 400 organization_scope_required', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: userId,
        tenantId,
        orgId: homeOrganizationId,
        isSuperAdmin: true,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: null,
        allowedIds: null,
      })

      const response = await handler(
        buildTagRequest(path, { cookie: 'om_selected_org=__all__' }),
      )

      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ code: 'organization_scope_required' }),
      )
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('allows cookieless superadmin default verified home organization', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: userId,
        tenantId,
        orgId: homeOrganizationId,
        isSuperAdmin: true,
      })
      resolveOrganizationScopeForRequestMock
        .mockResolvedValueOnce({
          tenantId,
          selectedId: null,
          filterIds: null,
          allowedIds: null,
        })
        .mockResolvedValueOnce({
          tenantId,
          selectedId: homeOrganizationId,
          filterIds: [homeOrganizationId],
          allowedIds: null,
        })

      const response = await handler(buildTagRequest(path))

      expect(response.status).toBe(okStatus)
      expect(commandBusExecuteMock).toHaveBeenCalledWith(
        commandId,
        expect.objectContaining({
          input: expect.objectContaining({
            tenantId,
            organizationId: homeOrganizationId,
          }),
          ctx: expect.objectContaining({
            selectedOrganizationId: homeOrganizationId,
            organizationIds: [homeOrganizationId],
          }),
        }),
      )
    })

    it('rejects stale/unavailable organization selection with 422 organization_selection_invalid without clearing cookie on POST', async () => {
      getAuthFromRequestMock.mockResolvedValueOnce({
        sub: userId,
        tenantId,
        orgId: homeOrganizationId,
      })
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [organizationId],
        allowedIds: [organizationId],
        selectionRejected: true,
      })

      const response = await handler(
        buildTagRequest(path, { cookie: `om_selected_org=${otherOrganizationId}` }),
      )

      expect(response.status).toBe(422)
      expect(response.headers.get('set-cookie')).toBeNull()
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({ code: 'organization_selection_invalid' }),
      )
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects feature-scope-rejected organization selection with 403 Forbidden', async () => {
      const rejectedScope = {
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [organizationId],
        selectionRejected: true,
      }
      isSelectionRejectedByFeatureScopeMock.mockReturnValueOnce(true)
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce(rejectedScope)

      const response = await handler(
        buildTagRequest(path, { cookie: `om_selected_org=${homeOrganizationId}` }),
      )

      expect(response.status).toBe(403)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects explicitly empty organization scope with 403 Forbidden', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: null,
        filterIds: [],
        allowedIds: [],
      })

      const response = await handler(buildTagRequest(path))

      expect(response.status).toBe(403)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects cross-tenant scope mismatch for non-superadmin with 403 Forbidden', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId: otherTenantId,
        selectedId: organizationId,
        filterIds: [organizationId],
        allowedIds: [organizationId],
      })

      const response = await handler(buildTagRequest(path))

      expect(response.status).toBe(403)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects mismatched explicit organizationId in request body with 403 Forbidden', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: organizationId,
        filterIds: [organizationId],
        allowedIds: [homeOrganizationId, organizationId],
      })

      const response = await handler(
        buildTagRequest(path, {
          cookie: `om_selected_org=${organizationId}`,
          body: { tagId, resourceId, organizationId: homeOrganizationId },
        }),
      )

      expect(response.status).toBe(403)
      expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })

    it('rejects mismatched snake_case organization_id in request body with 403 Forbidden', async () => {
      resolveOrganizationScopeForRequestMock.mockResolvedValueOnce({
        tenantId,
        selectedId: organizationId,
        filterIds: [organizationId],
        allowedIds: [homeOrganizationId, organizationId],
      })

      const response = await handler(
        buildTagRequest(path, {
          cookie: `om_selected_org=${organizationId}`,
          body: { tagId, resourceId, organization_id: homeOrganizationId },
        }),
      )

      expect(response.status).toBe(403)
      expect(commandBusExecuteMock).not.toHaveBeenCalled()
    })
  })
})
