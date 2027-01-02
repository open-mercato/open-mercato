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
const failJobMock = jest.fn()
const validateCrudMutationGuardMock = jest.fn()
const runCrudMutationGuardAfterSuccessMock = jest.fn()
const getGrantedFeaturesMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'crudMutationGuardService') {
      return {
        validateMutation: validateCrudMutationGuardMock,
        afterMutationSuccess: runCrudMutationGuardAfterSuccessMock,
      }
    }
    if (name === 'progressService') {
      return { createJob: createJobMock, failJob: failJobMock }
    }
    if (name === 'rbacService') {
      return { getGrantedFeatures: getGrantedFeaturesMock }
    }
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

const getAuthFromRequestMock = jest.fn(async () => ({
  sub: userId,
  tenantId,
  orgId: organizationId,
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => getAuthFromRequestMock(...args),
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

const resolveAuthorizedOrganizationIdForRequestMock = jest.fn(
  async ({ auth }: { auth?: { orgId?: string | null } }) => auth?.orgId ?? null,
)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    resolveAuthorizedOrganizationIdForRequestMock(...args),
}))

jest.mock('../../../../lib/bulkDeals', () => {
  const actual = jest.requireActual('../../../../lib/bulkDeals')
  return {
    ...actual,
    CUSTOMERS_DEALS_BULK_UPDATE_STAGE_QUEUE: 'customers-deals-bulk-update-stage',
    getCustomersQueue: jest.fn(() => ({ enqueue: enqueueMock })),
  }
})

import { POST } from '../route'

describe('customers deals bulk-update-stage route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    getAuthFromRequestMock.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: organizationId,
    })
    resolveAuthorizedOrganizationIdForRequestMock.mockImplementation(
      async ({ auth }: { auth?: { orgId?: string | null } }) => auth?.orgId ?? null,
    )
    getGrantedFeaturesMock.mockResolvedValue(['customers.deals.manage'])
    createJobMock.mockResolvedValue({ id: progressJobId })
    enqueueMock.mockResolvedValue(undefined)
    failJobMock.mockResolvedValue(undefined)
    validateCrudMutationGuardMock.mockResolvedValue({
      ok: true,
      shouldRunAfterSuccess: true,
      metadata: { token: 'guard' },
    })
    runCrudMutationGuardAfterSuccessMock.mockResolvedValue(undefined)
  })

  afterEach(() => registerMutationGuards([]))

  it('enqueues the stage selected by a registered update guard', async () => {
    const rewrittenStageId = '99999999-9999-4999-8999-999999999999'
    const validate = jest.fn(async () => ({ ok: true, modifiedPayload: { pipelineStageId: rewrittenStageId } }))
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.deal-stage-rewrite-target',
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

    expect(response.status).toBe(202)
    expect(validate).toHaveBeenCalledWith(expect.objectContaining({ operation: 'update', resourceId: dealId }))
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({ pipelineStageId: rewrittenStageId }))
  })

  it('runs registered guard afterSuccess hooks after enqueue and skips them on enqueue failure', async () => {
    const afterSuccess = jest.fn().mockResolvedValue(undefined)
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.deal-stage-after',
      targetEntity: 'customers.deal',
      operations: ['update'],
      features: ['customers.deals.manage'],
      validate: async () => ({
        ok: true,
        shouldRunAfterSuccess: true,
        metadata: { source: 'registry-stage' },
      }),
      afterSuccess,
    }] }])

    const okResponse = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(okResponse.status).toBe(202)
    expect(getGrantedFeaturesMock).toHaveBeenCalledWith(userId, { tenantId, organizationId })
    expect(afterSuccess).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId,
      userId,
      resourceKind: 'customers.deal',
      resourceId: dealId,
      operation: 'update',
      metadata: { source: 'registry-stage' },
    }))

    afterSuccess.mockClear()
    enqueueMock.mockRejectedValueOnce(new Error('queue offline'))

    const failResponse = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(failResponse.status).toBe(500)
    expect(failJobMock).toHaveBeenCalled()
    expect(afterSuccess).not.toHaveBeenCalled()
  })

  it('skips feature-gated registered guards when RBAC does not grant the required feature', async () => {
    const validate = jest.fn(async () => ({ ok: false, status: 403, body: { error: 'should_not_run' } }))
    getGrantedFeaturesMock.mockResolvedValueOnce(['customers.deals.view'])
    registerMutationGuards([{ moduleId: 'test', guards: [{
      id: 'test.deal-stage-feature-gated',
      targetEntity: 'customers.deal',
      operations: ['update'],
      features: ['customers.deals.manage'],
      validate,
    }] }])

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(202)
    expect(validate).not.toHaveBeenCalled()
  })

  it('returns 401 when auth.sub is blank', async () => {
    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: '   ',
      tenantId,
      orgId: organizationId,
    })

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(401)
    expect(validateCrudMutationGuardMock).not.toHaveBeenCalled()
    expect(enqueueMock).not.toHaveBeenCalled()
  })

  it('propagates a UUID-safe progress userId for API-key callers while keeping api_key subject for guards and queue scope', async () => {
    const keyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const apiKeySub = `api_key:${keyId}`
    getAuthFromRequestMock.mockResolvedValueOnce({
      sub: apiKeySub,
      isApiKey: true,
      keyId,
      userId,
      tenantId,
      orgId: organizationId,
    })

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(202)
    expect(getGrantedFeaturesMock).toHaveBeenCalledWith(apiKeySub, { tenantId, organizationId })
    expect(createJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'customers.deals.bulk_update_stage' }),
      { tenantId, organizationId, userId },
    )
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({
      scope: { organizationId, tenantId, userId: apiKeySub },
      accessSubject: expect.objectContaining({
        kind: 'principal',
        userId,
        apiKeyId: keyId,
        effectiveOrganizationId: organizationId,
      }),
    }))
  })

  it('uses the selected organization rather than home auth.orgId for non-superadmin callers', async () => {
    const selectedOrgId = '99999999-9999-4999-8999-999999999999'
    resolveAuthorizedOrganizationIdForRequestMock.mockResolvedValueOnce(selectedOrgId)

    const response = await POST(
      new Request('http://localhost/api/customers/deals/bulk-update-stage', {
        method: 'POST',
        body: JSON.stringify({ ids: [dealId], pipelineStageId: stageId }),
      }),
    )

    expect(response.status).toBe(202)
    expect(getGrantedFeaturesMock).toHaveBeenCalledWith(userId, { tenantId, organizationId: selectedOrgId })
    expect(createJobMock).toHaveBeenCalledWith(
      expect.objectContaining({ jobType: 'customers.deals.bulk_update_stage' }),
      { tenantId, organizationId: selectedOrgId, userId },
    )
    expect(enqueueMock).toHaveBeenCalledWith(expect.objectContaining({
      scope: { organizationId: selectedOrgId, tenantId, userId },
      accessSubject: expect.objectContaining({ effectiveOrganizationId: selectedOrgId }),
    }))
  })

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
