/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const pipelineId = '44444444-4444-4444-8444-444444444444'

const mutationGuard = { validateMutation: jest.fn(), afterMutationSuccess: jest.fn() }
const commandBusExecuteMock = jest.fn()

const commandBus = { execute: commandBusExecuteMock }
const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'crudMutationGuardService') return mutationGuard
    if (token === 'commandBus') return commandBus
    if (token === 'em') return {}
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
    allowedIds: [organizationId],
    tenantId,
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { POST, PUT, DELETE } from '../route'

const jsonRequest = (method: string, body: unknown) =>
  new Request('http://localhost/api/customers/pipelines', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('customers pipelines route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mutationGuard.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    mutationGuard.afterMutationSuccess.mockResolvedValue(undefined)
    commandBusExecuteMock.mockResolvedValue({ result: { pipelineId }, logEntry: null })
  })

  it('runs the guard before create and the after-success hook on success', async () => {
    const response = await POST(jsonRequest('POST', { name: 'Sales' }))

    expect(response.status).toBe(201)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.pipeline',
        operation: 'create',
        mutationPayload: expect.objectContaining({ name: 'Sales' }),
      }),
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.pipelines.create', expect.anything())
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'customers.pipeline', resourceId: pipelineId, operation: 'create' }),
    )
  })

  it('short-circuits create when the guard blocks the mutation', async () => {
    mutationGuard.validateMutation.mockResolvedValueOnce({ ok: false, status: 423, body: { error: 'locked' } })

    const response = await POST(jsonRequest('POST', { name: 'Sales' }))

    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: 'locked' })
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(mutationGuard.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('applies a registered guard’s edits within the request scope and reports the created pipeline ID', async () => {
    const afterSuccess = jest.fn()
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.pipeline-name',
      targetEntity: 'customers.pipeline',
      operations: ['create'],
      validate: async () => ({
        ok: true,
        modifiedPayload: { name: 'Regional Sales', tenantId: pipelineId, organizationId: pipelineId },
        shouldRunAfterSuccess: true,
      }),
      afterSuccess,
    }] }])
    try {
      const response = await POST(jsonRequest('POST', { name: 'Sales' }))

      expect(response.status).toBe(201)
      expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.pipelines.create', expect.objectContaining({
        input: expect.objectContaining({ name: 'Regional Sales', tenantId, organizationId }),
      }))
      expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({ resourceId: pipelineId, tenantId, organizationId }))
    } finally {
      registerMutationGuards([])
    }
  })

  it('guards update with the pipeline id as the resource', async () => {
    commandBusExecuteMock.mockResolvedValueOnce({ logEntry: null })

    const response = await PUT(jsonRequest('PUT', { id: pipelineId, name: 'Renamed' }))

    expect(response.status).toBe(200)
    expect(mutationGuard.validateMutation).toHaveBeenCalledWith(
      expect.objectContaining({ resourceKind: 'customers.pipeline', resourceId: pipelineId, operation: 'update' }),
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.pipelines.update', expect.anything())
    expect(mutationGuard.afterMutationSuccess).toHaveBeenCalled()
  })

  it('refuses an explicit outside organization before running the update guard', async () => {
    const response = await PUT(jsonRequest('PUT', { id: pipelineId, organizationId: userId }))

    expect(response.status).toBe(404)
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('applies update guard edits with the original record id', async () => {
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.update-pipelines',
      targetEntity: 'customers.pipeline',
      operations: ['update'],
      validate: async () => ({
        ok: true,
        modifiedPayload: { id: userId, name: 'Guard edit' },
      }),
    }] }])
    try {
      const response = await PUT(jsonRequest('PUT', { id: pipelineId, organizationId, name: 'Requested' }))

      expect(response.status).toBe(200)
      expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.pipelines.update', expect.objectContaining({
        input: expect.objectContaining({ id: pipelineId, name: 'Guard edit' }),
      }))
    } finally {
      registerMutationGuards([])
    }
  })

  it('short-circuits delete when the guard blocks the mutation', async () => {
    mutationGuard.validateMutation.mockResolvedValueOnce({ ok: false, status: 423, body: { error: 'locked' } })

    const response = await DELETE(jsonRequest('DELETE', { id: pipelineId }))

    expect(response.status).toBe(423)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})
