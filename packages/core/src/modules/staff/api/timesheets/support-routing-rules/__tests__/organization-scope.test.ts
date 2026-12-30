/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const ALLOWED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const TASK_ID = '44444444-4444-4444-8444-444444444444'
const PROJECT_ID = '55555555-5555-4555-8555-555555555555'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrganizationScope = jest.fn()
const mockResolveFeatureAccess = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockCommandBusExecute = jest.fn()
const mockEmFindOne = jest.fn()
const mockResolveListProjectAccess = jest.fn()

const em = {
  fork: () => em,
  findOne: (...args: unknown[]) => mockEmFindOne(...args),
}

const container = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return em
    if (token === 'commandBus') return { execute: mockCommandBusExecute }
    throw new Error(`Unexpected resolve: ${token}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: jest.fn(async () => {}),
}))

jest.mock('../../../../lib/time-tracking/featureAccess', () => ({
  resolveFeatureAccess: (...args: unknown[]) => mockResolveFeatureAccess(...args),
}))

jest.mock('../../../../lib/time-tracking/listProjectAccess', () => ({
  resolveListProjectAccess: (...args: unknown[]) => mockResolveListProjectAccess(...args),
}))

import { POST as fallbackProjectPost } from '../fallback-project/route'
import { createTaskAssignmentPostHandler } from '../../../../lib/time-tracking/taskAssignmentRoute'

const claimPost = createTaskAssignmentPostHandler('claim')

describe('staff timesheets inline fallback routes organization scope (#13898)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    mockResolveFeatureAccess.mockResolvedValue({ allowed: true, grantedFeatures: ['staff.timesheets.settings.manage', 'staff.timesheets.tasks.view'] })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: jest.fn(async () => {}) })
    mockResolveListProjectAccess.mockResolvedValue({ canManageAll: true, projectIds: [PROJECT_ID] })
    mockEmFindOne.mockResolvedValue({ id: TASK_ID, timeProjectId: PROJECT_ID, updatedAt: new Date('2026-01-01T00:00:00.000Z') })
    mockCommandBusExecute.mockResolvedValue({
      result: { ruleId: '66666666-6666-4666-8666-666666666666', timeProjectId: PROJECT_ID, created: true, taskId: TASK_ID },
      logEntry: null,
    })
  })

  it('denies home org A with 403 on fallback-project and task claim when role is limited to org B and no org is selected', async () => {
    mockResolveOrganizationScope.mockResolvedValue({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })

    const fallbackRes = await fallbackProjectPost(
      new Request('http://localhost/api/staff/timesheets/support-routing-rules/fallback-project', { method: 'POST' }),
    )
    const claimRes = await claimPost(
      new Request(`http://localhost/api/staff/timesheets/tasks/${TASK_ID}/claim`, { method: 'POST' }),
      { params: Promise.resolve({ id: TASK_ID }) },
    )

    expect(fallbackRes.status).toBe(403)
    expect(claimRes.status).toBe(403)
    expect(mockResolveFeatureAccess).not.toHaveBeenCalled()
    expect(mockRunRouteMutationGuards).not.toHaveBeenCalled()
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })

  it('allows org B when selected and preserves home org A for unrestricted users', async () => {
    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: ALLOWED_ORG_ID,
      filterIds: [ALLOWED_ORG_ID],
      allowedIds: [ALLOWED_ORG_ID],
    })
    const fallbackSelected = await fallbackProjectPost(
      new Request('http://localhost/api/staff/timesheets/support-routing-rules/fallback-project', { method: 'POST' }),
    )
    expect(fallbackSelected.status).toBe(201)
    expect(mockCommandBusExecute).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ input: { tenantId: TENANT_ID, organizationId: ALLOWED_ORG_ID } }),
    )

    mockResolveOrganizationScope.mockResolvedValueOnce({
      tenantId: TENANT_ID,
      selectedId: null,
      filterIds: null,
      allowedIds: null,
    })
    const claimUnrestricted = await claimPost(
      new Request(`http://localhost/api/staff/timesheets/tasks/${TASK_ID}/claim`, { method: 'POST' }),
      { params: Promise.resolve({ id: TASK_ID }) },
    )
    expect(claimUnrestricted.status).toBe(200)
    expect(mockEmFindOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: TASK_ID, organizationId: HOME_ORG_ID }),
    )
  })
})
