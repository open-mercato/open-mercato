/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const stageId = '55555555-5555-4555-8555-555555555555'
const pipelineId = '44444444-4444-4444-8444-444444444444'

const validateCrudMutationGuardMock = jest.fn()
const runCrudMutationGuardAfterSuccessMock = jest.fn()
const commandBusExecuteMock = jest.fn()

const commandBus = { execute: commandBusExecuteMock }
const container = {
  resolve: jest.fn((token: string) => {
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

<<<<<<< HEAD
jest.mock('@open-mercato/shared/lib/crud/mutation-guard', () => ({
  validateCrudMutationGuard: (...args: unknown[]) => validateCrudMutationGuardMock(...args),
  runCrudMutationGuardAfterSuccess: (...args: unknown[]) => runCrudMutationGuardAfterSuccessMock(...args),
}))

=======
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
>>>>>>> 8b5625333b (fix(api): authorize organization targets in scoped payloads (#10338) (#10585))
import { POST, PUT, DELETE } from '../route'

const jsonRequest = (method: string, body: unknown) =>
  new Request('http://localhost/api/customers/pipeline-stages', {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('customers pipeline-stages route mutation guard', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    validateCrudMutationGuardMock.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: { token: 'guard' } })
    runCrudMutationGuardAfterSuccessMock.mockResolvedValue(undefined)
    commandBusExecuteMock.mockResolvedValue({ result: { stageId }, logEntry: null })
  })

  it('runs the guard before create and the after-success hook on success', async () => {
    const response = await POST(jsonRequest('POST', { pipelineId, label: 'Lead' }))

    expect(response.status).toBe(201)
    expect(validateCrudMutationGuardMock).toHaveBeenCalledWith(
      container,
      expect.objectContaining({
        tenantId,
        organizationId,
        userId,
        resourceKind: 'customers.pipelineStage',
        operation: 'create',
      }),
    )
    expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.pipeline-stages.create', expect.anything())
    expect(runCrudMutationGuardAfterSuccessMock).toHaveBeenCalledWith(
      container,
      expect.objectContaining({ resourceKind: 'customers.pipelineStage', resourceId: stageId, operation: 'create' }),
    )
  })

  it('short-circuits create when the guard blocks the mutation', async () => {
    validateCrudMutationGuardMock.mockResolvedValueOnce({ ok: false, status: 423, body: { error: 'locked' } })

    const response = await POST(jsonRequest('POST', { pipelineId, label: 'Lead' }))

    expect(response.status).toBe(423)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(runCrudMutationGuardAfterSuccessMock).not.toHaveBeenCalled()
  })

  it('guards update with the stage id as the resource', async () => {
    commandBusExecuteMock.mockResolvedValueOnce({ logEntry: null })

    const response = await PUT(jsonRequest('PUT', { id: stageId, label: 'Renamed' }))

    expect(response.status).toBe(200)
    expect(validateCrudMutationGuardMock).toHaveBeenCalledWith(
      container,
      expect.objectContaining({ resourceKind: 'customers.pipelineStage', resourceId: stageId, operation: 'update' }),
    )
    expect(runCrudMutationGuardAfterSuccessMock).toHaveBeenCalled()
  })

  it('refuses an explicit outside organization before running the update guard', async () => {
    const response = await PUT(jsonRequest('PUT', { id: stageId, organizationId: userId }))

    expect(response.status).toBe(404)
    expect(mutationGuard.validateMutation).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('applies update guard edits with the original record id', async () => {
    registerMutationGuards([{ moduleId: 'example', guards: [{
      id: 'example.update-pipeline-stages',
      targetEntity: 'customers.pipelineStage',
      operations: ['update'],
      validate: async () => ({
        ok: true,
        modifiedPayload: { id: userId, label: 'Guard edit' },
      }),
    }] }])
    try {
      const response = await PUT(jsonRequest('PUT', { id: stageId, organizationId, label: 'Requested' }))

      expect(response.status).toBe(200)
      expect(commandBusExecuteMock).toHaveBeenCalledWith('customers.pipeline-stages.update', expect.objectContaining({
        input: expect.objectContaining({ id: stageId, label: 'Guard edit' }),
      }))
    } finally {
      registerMutationGuards([])
    }
  })

  it('short-circuits delete when the guard blocks the mutation', async () => {
    validateCrudMutationGuardMock.mockResolvedValueOnce({ ok: false, status: 423, body: { error: 'locked' } })

    const response = await DELETE(jsonRequest('DELETE', { id: stageId }))

    expect(response.status).toBe(423)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})
