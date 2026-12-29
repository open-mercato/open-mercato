/**
 * POST /api/workflows/instances/[id]/step-progress
 *
 * Route-level auth, RBAC, organization-scoping, rejected-selection, and
 * mutation-guard boundary tests for the step progress write endpoint.
 */

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('../../lib/step-progress', () => {
  const actual = jest.requireActual('../../lib/step-progress')
  return {
    ...actual,
    reportStepProgress: jest.fn(),
  }
})

jest.mock('../../lib/report-error-safely', () => ({
  reportErrorSafely: jest.fn(),
}))

import { NextRequest } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveOrganizationScopeForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getAllMutationGuards,
  registerMutationGuards,
} from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { POST as postStepProgress } from '../instances/[id]/step-progress/route'
import { reportStepProgress } from '../../lib/step-progress'
import { reportErrorSafely } from '../../lib/report-error-safely'
import { expectMutationHandlerRejectsCrossTenantRecord } from './helpers/orgScopeAssertions'

const mockCreateRequestContainer = createRequestContainer as jest.Mock
const mockGetAuthFromRequest = getAuthFromRequest as jest.Mock
const mockResolveScope = resolveOrganizationScopeForRequest as jest.Mock
const mockFindOneWithDecryption = findOneWithDecryption as jest.Mock
const mockReportStepProgress = reportStepProgress as jest.Mock
const mockReportErrorSafely = reportErrorSafely as jest.Mock

describe('POST /api/workflows/instances/[id]/step-progress', () => {
  const tenantId = 'tenant-1'
  const homeOrgId = 'org-1'
  const selectedOrgId = 'org-2'
  const userId = 'user-1'
  const instanceId = '11111111-1111-4111-8111-111111111111'
  const stepInstanceId = '22222222-2222-4222-8222-222222222222'

  let mockEm: Record<string, jest.Mock>
  let mockRbacService: {
    userHasAllFeatures: jest.Mock
    getGrantedFeatures: jest.Mock
  }
  let mockGuardService: {
    validateMutation: jest.Mock
    afterMutationSuccess: jest.Mock
  }

  function makeInstance(overrides: Record<string, unknown> = {}) {
    return {
      id: instanceId,
      status: 'PAUSED',
      tenantId,
      organizationId: homeOrgId,
      deletedAt: null,
      ...overrides,
    }
  }

  function makeRequest(body: unknown, id = instanceId) {
    return new NextRequest(`http://localhost/api/workflows/instances/${id}/step-progress`, {
      method: 'POST',
      body: typeof body === 'string' ? body : JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    })
  }

  function runPost(body: unknown, id = instanceId) {
    return postStepProgress(makeRequest(body, id), { params: Promise.resolve({ id }) })
  }

  beforeEach(() => {
    jest.clearAllMocks()

    mockEm = { findOne: jest.fn(), find: jest.fn(), flush: jest.fn() }
    mockRbacService = {
      userHasAllFeatures: jest.fn().mockResolvedValue(true),
      getGrantedFeatures: jest.fn().mockResolvedValue(['workflows.instances.signal']),
    }
    mockGuardService = {
      validateMutation: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: true }),
      afterMutationSuccess: jest.fn().mockResolvedValue(undefined),
    }

    mockCreateRequestContainer.mockResolvedValue({
      hasRegistration: jest.fn(() => true),
      resolve: jest.fn((token: string) => {
        if (token === 'em') return mockEm
        if (token === 'rbacService') return mockRbacService
        if (token === 'crudMutationGuardService') return mockGuardService
        throw new Error(`Unexpected DI token in test: ${token}`)
      }),
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: userId,
      tenantId,
      orgId: homeOrgId,
      isSuperAdmin: false,
    })
    mockResolveScope.mockResolvedValue({
      selectedId: homeOrgId,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
    })
    mockFindOneWithDecryption.mockResolvedValue(makeInstance())
    mockReportStepProgress.mockResolvedValue({
      ok: true,
      stepInstanceId,
      stepId: 'call_customer',
      status: 'ACTIVE',
      subStatus: 'on_call',
      subStatusChanged: true,
      logged: true,
    })
  })

  test('returns 400 on malformed workflow UUID without resolving container', async () => {
    const response = await runPost({ stepId: 'call', subStatus: 'ringing' }, 'not-a-uuid')

    expect(response.status).toBe(400)
    expect(mockCreateRequestContainer).not.toHaveBeenCalled()
  })

  test('returns 401 when unauthenticated', async () => {
    mockGetAuthFromRequest.mockResolvedValue(null)

    const response = await runPost({ stepId: 'call', subStatus: 'ringing' })

    expect(response.status).toBe(401)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockReportStepProgress).not.toHaveBeenCalled()
  })

  test('returns 403 when missing workflows.instances.signal before querying WorkflowInstance', async () => {
    mockRbacService.userHasAllFeatures.mockResolvedValue(false)

    const response = await runPost({ stepId: 'call', subStatus: 'ringing' })

    expect(response.status).toBe(403)
    expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
      userId,
      ['workflows.instances.signal'],
      { tenantId, organizationId: homeOrgId },
    )
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockReportStepProgress).not.toHaveBeenCalled()
  })

  test('returns 422 organization_selection_invalid when selected organization is rejected', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: homeOrgId,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId,
      selectionRejected: true,
    })

    const response = await runPost({ stepId: 'call', subStatus: 'ringing' })

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockReportStepProgress).not.toHaveBeenCalled()
  })

  test('returns 403 when scope tenant differs from auth tenant or scope is explicitly empty', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: homeOrgId,
      filterIds: [homeOrgId],
      allowedIds: [homeOrgId],
      tenantId: 'tenant-other',
    })
    const crossTenantRes = await runPost({ stepId: 'call', subStatus: 'ringing' })
    expect(crossTenantRes.status).toBe(403)

    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId,
    })
    const emptyScopeRes = await runPost({ stepId: 'call', subStatus: 'ringing' })
    expect(emptyScopeRes.status).toBe(403)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  test('returns 404 for an instance outside the caller tenant/organization scope', async () => {
    await expectMutationHandlerRejectsCrossTenantRecord({
      findOne: mockFindOneWithDecryption,
      runHandler: () => runPost({ stepId: 'call', subStatus: 'ringing' }),
      tenantId,
      organizationId: homeOrgId,
      recordId: instanceId,
    })
    expect(mockReportStepProgress).not.toHaveBeenCalled()
  })

  test('scopes RBAC, lookup, guard, and progress write to selected org when non-superadmin selects org != home org', async () => {
    mockResolveScope.mockResolvedValue({
      selectedId: selectedOrgId,
      filterIds: [selectedOrgId],
      allowedIds: [homeOrgId, selectedOrgId],
      tenantId,
    })
    const selectedInstance = makeInstance({ organizationId: selectedOrgId })
    mockFindOneWithDecryption.mockResolvedValue(selectedInstance)

    const response = await runPost({ stepId: 'call_customer', subStatus: 'on_call', message: 'Connected' })

    expect(response.status).toBe(200)
    expect(mockRbacService.userHasAllFeatures).toHaveBeenCalledWith(
      userId,
      ['workflows.instances.signal'],
      { tenantId, organizationId: selectedOrgId },
    )
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      expect.objectContaining({ deletedAt: null, id: instanceId, tenantId, organizationId: selectedOrgId }),
      undefined,
      { tenantId, organizationId: selectedOrgId },
    )
    expect(mockReportStepProgress).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        instanceId,
        tenantId,
        organizationId: selectedOrgId,
        userId,
        stepId: 'call_customer',
        subStatus: 'on_call',
        message: 'Connected',
      }),
      { resolvedInstance: selectedInstance },
    )
    expect(mockGuardService.afterMutationSuccess).toHaveBeenCalledTimes(1)
  })

  test('returns 400 on invalid JSON or malformed subStatus', async () => {
    const badJson = await runPost('{not-json')
    expect(badJson.status).toBe(400)

    const badKey = await runPost({ stepId: 'call', subStatus: 'Not A Key' })
    expect(badKey.status).toBe(400)
    expect(mockReportStepProgress).not.toHaveBeenCalled()
  })

  test('honors mutation guard refusal and applies modifiedPayload when transformed', async () => {
    mockGuardService.validateMutation.mockResolvedValueOnce({
      ok: false,
      status: 422,
      body: { error: 'Blocked by policy' },
    })
    const blocked = await runPost({ stepId: 'call_customer', subStatus: 'ringing' })
    expect(blocked.status).toBe(422)
    expect(mockReportStepProgress).not.toHaveBeenCalled()

    const previousEntries = getAllMutationGuards()
    registerMutationGuards([
      {
        moduleId: 'test',
        guards: [
          {
            id: 'test.step-progress-transform',
            targetEntity: 'workflows.instance',
            operations: ['update'],
            async validate() {
              return {
                ok: true,
                modifiedPayload: { stepId: 'call_customer', subStatus: 'on_call', message: 'Sanitized' },
              }
            },
          },
        ],
      },
    ])
    try {
      const transformed = await runPost({ stepId: 'call_customer', subStatus: 'ringing', message: 'Original' })
      expect(transformed.status).toBe(200)
      expect(mockReportStepProgress).toHaveBeenCalledWith(
        mockEm,
        expect.objectContaining({ subStatus: 'on_call', message: 'Sanitized' }),
        expect.objectContaining({ resolvedInstance: expect.objectContaining({ id: instanceId }) }),
      )
    } finally {
      registerMutationGuards(
        previousEntries.map((entry) => ({ moduleId: entry.moduleId, guards: [entry.guard] })),
      )
    }
  })

  test('maps step_not_found to 404 and step_not_active to 409 without running afterSuccess', async () => {
    mockReportStepProgress.mockResolvedValueOnce({ ok: false, reason: 'step_not_found' })
    const notFound = await runPost({ stepId: 'missing', subStatus: 'ringing' })
    expect(notFound.status).toBe(404)
    await expect(notFound.json()).resolves.toMatchObject({ code: 'WORKFLOW_STEP_NOT_FOUND' })

    mockReportStepProgress.mockResolvedValueOnce({ ok: false, reason: 'step_not_active' })
    const notActive = await runPost({ stepId: 'done', subStatus: 'ending' })
    expect(notActive.status).toBe(409)
    await expect(notActive.json()).resolves.toMatchObject({ code: 'WORKFLOW_STEP_NOT_ACTIVE' })
    expect(mockGuardService.afterMutationSuccess).not.toHaveBeenCalled()
  })

  test('reports unexpected failures through reportErrorSafely and returns 500', async () => {
    const boom = new Error('db connection lost')
    mockReportStepProgress.mockRejectedValueOnce(boom)

    const response = await runPost({ stepId: 'call_customer', subStatus: 'on_call' })

    expect(response.status).toBe(500)
    expect(mockReportErrorSafely).toHaveBeenCalledWith(boom, {
      module: 'workflows',
      code: 'workflows.api.instances_by_id_step_progress.post',
    })
  })
})
