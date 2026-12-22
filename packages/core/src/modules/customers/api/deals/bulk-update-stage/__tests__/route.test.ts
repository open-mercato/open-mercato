/** @jest-environment node */

import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const dealId = '44444444-4444-4444-8444-444444444444'
const secondDealId = '77777777-7777-4777-8777-777777777777'
const thirdDealId = '88888888-8888-4888-8888-888888888888'
const stageId = '55555555-5555-4555-8555-555555555555'
const progressJobId = '66666666-6666-4666-8666-666666666666'

const createJobMock = jest.fn()
const enqueueMock = jest.fn()
const validateCrudMutationGuardMock = jest.fn()
const runCrudMutationGuardAfterSuccessMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') {
      return {
        validateMutation: validateCrudMutationGuardMock,
        afterMutationSuccess: runCrudMutationGuardAfterSuccessMock,
      }
    }
    if (name === 'progressService') {
      return { createJob: createJobMock }
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({
    sub: userId,
    tenantId,
    orgId: organizationId,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (_key: string, fallback: string, replacements?: Record<string, unknown>) => {
      if (!replacements) return fallback
      return fallback.replace(/\{(\w+)\}/g, (_, key) => String(replacements[key] ?? `{${key}}`))
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async ({ auth }: { auth?: { orgId?: string | null } }) => auth?.orgId ?? null),
}))

jest.mock('../../../../lib/bulkDeals', () => ({
  CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE: 'customers-deals-bulk-update-stage',
  getCustomersQueue: jest.fn(() => ({ enqueue: enqueueMock })),
}))

import { POST } from '../route'

describe('customers deals bulk-update-stage route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    createJobMock.mockResolvedValue({ id: progressJobId })
    enqueueMock.mockResolvedValue(undefined)
    validateCrudMutationGuardMock.mockResolvedValue({
      ok: true,
      shouldRunAfterSuccess: true,
      metadata: { token: 'guard' },
    })
    runCrudMutationGuardAfterSuccessMock.mockResolvedValue(undefined)
  })

  afterEach(() => registerMutationGuards([]))

  it('stops before starting a job when a registered update guard denies the operation', async () => {
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.deal-stage',
      targetEntity: 'customers.deal',
      operations: ['update'],
      validate: async () => ({ ok: false, status: 403, body: { error: 'test_policy' } }),
    }] }])

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(403)
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('creates a progress job and enqueues the scoped stage update payload', async () => {
    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(202)
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      progressJobId,
    })
    expect(createJobMock).toHaveBeenCalledWith(
      expect.objectContaining({
        jobType: 'customers.deals.bulk_update_stage',
        totalCount: 1,
        meta: expect.objectContaining({ pipelineStageId: stageId }),
      }),
      { tenantId, organizationId, userId },
    )
    expect(enqueueMock).toHaveBeenCalledWith({
      progressJobId,
      ids: [dealId],
      pipelineStageId: stageId,
      scope: { organizationId, tenantId, userId },
      accessSubject: {
        kind: 'principal',
        userId,
        tenantId,
        apiKeyId: null,
        requiredFeatures: ['customers.deals.manage'],
        effectiveOrganizationId: organizationId,
      },
    })
    expect(runCrudMutationGuardAfterSuccessMock).toHaveBeenCalled()
  })

  it('returns 400 when the request body fails zod validation', async () => {
    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({ ok: false })
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns 400 when ids contains a non-UUID', async () => {
    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: ['not-a-uuid'], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(400)
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns mutation-guard status when the guard rejects', async () => {
    validateCrudMutationGuardMock.mockResolvedValueOnce({
      ok: false,
      status: 409,
      body: { error: { code: 'RECORD_LOCKED' } },
    })

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'RECORD_LOCKED' } })
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
    expect(runCrudMutationGuardAfterSuccessMock).not.toHaveBeenCalled()
  })

  it('re-authorizes the final bulk deal id set when a guard rewrites ids and honors denial', async () => {
    const validate = jest.fn()
      .mockResolvedValueOnce({ ok: true, modifiedPayload: { ids: [secondDealId] } })
      .mockResolvedValueOnce({ ok: false, status: 403, body: { error: 'rewritten_target_denied' } })
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.deal-stage-rewrite',
      targetEntity: 'customers.deal',
      operations: ['update'],
      validate,
    }] }])

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(403)
    expect(validate).toHaveBeenCalledTimes(2)
    expect(validate.mock.calls[0][0].resourceId).toBe(dealId)
    expect(validate.mock.calls[1][0].resourceId).toBe(secondDealId)
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('returns 409 when a guard keeps rewriting the bulk deal id set on the second pass', async () => {
    const validate = jest.fn()
      .mockResolvedValueOnce({ ok: true, modifiedPayload: { ids: [secondDealId] } })
      .mockResolvedValueOnce({ ok: true, modifiedPayload: { ids: [thirdDealId] } })
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.deal-stage-oscillate',
      targetEntity: 'customers.deal',
      operations: ['update'],
      validate,
    }] }])

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(409)
    expect(validate).toHaveBeenCalledTimes(2)
    expect(createJobMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })
})
