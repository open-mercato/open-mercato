/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const entityId = '66666666-6666-4666-8666-666666666666'
const tagId = '77777777-7777-4777-8777-777777777777'
const assignmentId = '88888888-8888-4888-8888-888888888888'

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const commandBusExecuteMock = jest.fn()

const commandBus = { execute: commandBusExecuteMock }
const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'crudMutationGuardService') return mutationGuard
    if (token === 'commandBus') return commandBus
    return {}
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: userId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: organizationId,
    filterIds: [organizationId],
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { POST } from '../route'

const unassignRequest = () =>
  new Request('http://localhost/api/customers/tags/unassign', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tagId, entityId }),
  })

describe('customers tags unassign route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    commandBusExecuteMock.mockResolvedValue({ result: { assignmentId }, logEntry: null })
  })

  it('runs the guard before unassign and the after-success hook on success', async () => {
    const response = await POST(unassignRequest())

    expect(response.status).toBe(200)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.tagAssignment',
        resourceId: entityId,
        operation: 'custom',
      }),
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.tags.unassign', expect.anything())
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalled()
  })

  it('short-circuits unassign when the guard blocks the mutation', async () => {
    mutationGuard.validateMutation.mockResolvedValueOnce({ ok: false, status: 423, body: { error: 'locked' } })

    const response = await POST(unassignRequest())

    expect(response.status).toBe(423)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })
})
