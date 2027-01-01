/** @jest-environment node */

import { describe, it, expect, beforeEach, jest } from '@jest/globals'

const tenantId = '11111111-1111-4111-8111-111111111111'
const orgA = '22222222-2222-4222-8222-22222222222a'
const orgB = '22222222-2222-4222-8222-22222222222b'
const actorId = '33333333-3333-4333-8333-333333333333'
const colleagueMemberA = '44444444-4444-4444-8444-44444444444a'
const selfMemberA = '44444444-4444-4444-8444-44444444445a'
const memberB = '44444444-4444-4444-8444-44444444444b'

let selectedOrgId = orgB
let allowedOrgIds: string[] = [orgA, orgB]
let hasEmployeeRole = true
let hasPlannerRoleInB = true
let rbacRegistered = true
let memberRecords: Array<{ id: string; userId: string; tenantId: string; organizationId: string; deletedAt: null }> = []

const commandBusExecuteMock = jest.fn(async () => ({
  result: { ruleId: '55555555-5555-4555-8555-555555555555', ruleSetId: '66666666-6666-4666-8666-666666666666' },
  logEntry: null,
}))
let ruleRecords: Array<{
  id: string
  tenantId: string
  organizationId: string
  subjectType: string
  subjectId: string
  kind: string
  deletedAt: null
}> = []

const findOneWithDecryptionMock = jest.fn(async (
  _em: unknown,
  _entity: unknown,
  where: Record<string, unknown>,
) => {
  if (where.id) {
    return ruleRecords.find((record) =>
      record.id === where.id
      && (!where.tenantId || record.tenantId === where.tenantId)
      && (!where.organizationId || record.organizationId === where.organizationId),
    ) ?? null
  }
  return memberRecords.find((record) =>
    record.userId === where.userId
    && (!where.tenantId || record.tenantId === where.tenantId)
    && (!where.organizationId || record.organizationId === where.organizationId),
  ) ?? null
})
const findWithDecryptionMock = jest.fn(async (
  _em: unknown,
  _entity: unknown,
  where: Record<string, unknown>,
) => {
  if (where.userId) {
    return memberRecords.filter((record) =>
      record.userId === where.userId
      && (!where.tenantId || record.tenantId === where.tenantId)
      && (!where.organizationId || record.organizationId === where.organizationId),
    )
  }
  return []
})

const userHasAllFeaturesMock = jest.fn(async (
  _userId: string,
  required: string[],
  scope: { tenantId: string | null; organizationId: string | null },
) => {
  const granted = new Set<string>()
  if (hasEmployeeRole) {
    granted.add('planner.view')
    granted.add('staff.my_availability.manage')
  }
  if (hasPlannerRoleInB && scope.organizationId === orgB) {
    granted.add('planner.manage_availability')
  }
  return required.every((feature) => granted.has(feature))
})

const rbacServiceMock = {
  userHasAllFeatures: userHasAllFeaturesMock,
}

import { resolveAvailabilityWriteAccess as staffResolveAvailabilityWriteAccess } from '../../../staff/lib/availabilityAccess'

const container = {
  resolve: jest.fn((name: string, opts?: { allowUnregistered?: boolean }) => {
    if (name === 'availabilityAccessResolver') {
      return { resolveAvailabilityWriteAccess: staffResolveAvailabilityWriteAccess }
    }
    if (name === 'rbacService') {
      if (rbacRegistered) return rbacServiceMock
      if (opts?.allowUnregistered) return undefined
      throw new Error('rbacService not registered')
    }
    if (name === 'commandBus') return { execute: commandBusExecuteMock }
    if (name === 'em') return {}
    if (opts?.allowUnregistered) return undefined
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: actorId, tenantId, orgId: selectedOrgId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    tenantId,
    selectedId: selectedOrgId,
    filterIds: [selectedOrgId],
    allowedIds: allowedOrgIds,
  })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? 'error',
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryptionMock(...(args as [unknown, unknown, Record<string, unknown>])),
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

const reportErrorMock = jest.fn()

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: jest.fn(() => ({ reportError: reportErrorMock })),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({
    ok: true,
    modifiedPayload: null,
    runAfterSuccess: async () => undefined,
  })),
}))

import { POST as postWeekly } from '../availability-weekly'
import { POST as postDateSpecific } from '../availability-date-specific'
import { POST as postRule, PUT as putRule, DELETE as deleteRule } from '../availability'
import { POST as postRuleSet } from '../availability-rule-sets'

function makeRequest(path: string, body: unknown, method = 'POST'): Request {
  return new Request(`http://localhost/api/planner/${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'DELETE' ? {} : { body: JSON.stringify(body) }),
  })
}

describe('planner availability routes — target organization permission check (#13928)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    selectedOrgId = orgB
    allowedOrgIds = [orgA, orgB]
    hasEmployeeRole = true
    hasPlannerRoleInB = true
    rbacRegistered = true
    memberRecords = []
    ruleRecords = []
  })

  it('denies POST /api/planner/availability-weekly for org A when planner.manage_availability is only held in selected org B', async () => {
    const response = await postWeekly(makeRequest('availability-weekly', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: colleagueMemberA,
      timezone: 'Europe/Warsaw',
      windows: [{ weekday: 1, start: '03:00', end: '04:00' }],
    }))

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      actorId,
      ['planner.manage_availability'],
      { tenantId, organizationId: orgA },
    )
  })

  it('denies POST /api/planner/availability for org A when planner.manage_availability is only held in selected org B', async () => {
    const response = await postRule(makeRequest('availability', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: colleagueMemberA,
      timezone: 'Europe/Warsaw',
      rrule: 'DTSTART:20260601T030000Z\nDURATION:PT1H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      kind: 'availability',
    }))

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      actorId,
      ['planner.manage_availability'],
      { tenantId, organizationId: orgA },
    )
  })

  it('denies POST /api/planner/availability-date-specific for org A when planner.manage_availability is only held in selected org B', async () => {
    const response = await postDateSpecific(makeRequest('availability-date-specific', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: colleagueMemberA,
      timezone: 'Europe/Warsaw',
      date: '2026-06-15',
      windows: [{ start: '03:00', end: '04:00' }],
    }))

    expect(response.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      actorId,
      ['planner.manage_availability'],
      { tenantId, organizationId: orgA },
    )
  })

  it('allows writing to org B when org B is selected and planner.manage_availability is held in org B', async () => {
    const weekly = await postWeekly(makeRequest('availability-weekly', {
      tenantId,
      organizationId: orgB,
      subjectType: 'member',
      subjectId: memberB,
      timezone: 'Europe/Warsaw',
      windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
    }))
    expect(weekly.status).toBe(200)

    const rule = await postRule(makeRequest('availability', {
      tenantId,
      organizationId: orgB,
      subjectType: 'member',
      subjectId: memberB,
      timezone: 'Europe/Warsaw',
      rrule: 'DTSTART:20260601T090000Z\nDURATION:PT8H\nRRULE:FREQ=WEEKLY;BYDAY=MO',
      kind: 'availability',
    }))
    expect(rule.status).toBe(201)

    const dateSpecific = await postDateSpecific(makeRequest('availability-date-specific', {
      tenantId,
      organizationId: orgB,
      subjectType: 'member',
      subjectId: memberB,
      timezone: 'Europe/Warsaw',
      date: '2026-06-15',
      windows: [{ start: '09:00', end: '17:00' }],
    }))
    expect(dateSpecific.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledTimes(3)
  })

  it('preserves controls: denies with A selected, with only the B role, or with only the employee role', async () => {
    // Control 1: A selected
    selectedOrgId = orgA
    const withASelected = await postWeekly(makeRequest('availability-weekly', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: colleagueMemberA,
      timezone: 'Europe/Warsaw',
      windows: [{ weekday: 1, start: '03:00', end: '04:00' }],
    }))
    expect(withASelected.status).toBe(403)

    // Control 2: only the B role (no access to A)
    selectedOrgId = orgB
    hasEmployeeRole = false
    allowedOrgIds = [orgB]
    const onlyBRole = await postWeekly(makeRequest('availability-weekly', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: colleagueMemberA,
      timezone: 'Europe/Warsaw',
      windows: [{ weekday: 1, start: '03:00', end: '04:00' }],
    }))
    expect(onlyBRole.status).toBe(403)

    // Control 3: only the employee role
    hasEmployeeRole = true
    hasPlannerRoleInB = false
    allowedOrgIds = [orgA, orgB]
    const onlyEmployee = await postWeekly(makeRequest('availability-weekly', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: colleagueMemberA,
      timezone: 'Europe/Warsaw',
      windows: [{ weekday: 1, start: '03:00', end: '04:00' }],
    }))
    expect(onlyEmployee.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('scopes StaffTeamMember self-management lookup to the target organization', async () => {
    memberRecords = [
      { id: memberB, userId: actorId, tenantId, organizationId: orgB, deletedAt: null },
      { id: selfMemberA, userId: actorId, tenantId, organizationId: orgA, deletedAt: null },
    ]

    // Trying to write org B member id into org A must be denied even though user owns memberB
    const crossOrgSelf = await postWeekly(makeRequest('availability-weekly', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: memberB,
      timezone: 'Europe/Warsaw',
      windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
    }))
    expect(crossOrgSelf.status).toBe(403)

    // Writing own org A member with staff.my_availability.manage in org A succeeds
    const ownOrgASelf = await postWeekly(makeRequest('availability-weekly', {
      tenantId,
      organizationId: orgA,
      subjectType: 'member',
      subjectId: selfMemberA,
      timezone: 'Europe/Warsaw',
      windows: [{ weekday: 1, start: '09:00', end: '17:00' }],
    }))
    expect(ownOrgASelf.status).toBe(200)
    expect(findWithDecryptionMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ userId: actorId, tenantId, organizationId: orgA, deletedAt: null }),
      expect.objectContaining({ orderBy: { organizationId: 'asc', createdAt: 'asc', id: 'asc' } }),
      { tenantId, organizationId: orgA },
    )
  })

  it('denies POST /api/planner/availability-rule-sets for org A when planner.manage_availability is only held in selected org B', async () => {
    const denied = await postRuleSet(makeRequest('availability-rule-sets', {
      tenantId,
      organizationId: orgA,
      name: 'Cross-org rule set',
      timezone: 'Europe/Warsaw',
    }))
    expect(denied.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(userHasAllFeaturesMock).toHaveBeenCalledWith(
      actorId,
      ['planner.manage_availability'],
      { tenantId, organizationId: orgA },
    )

    const allowed = await postRuleSet(makeRequest('availability-rule-sets', {
      tenantId,
      organizationId: orgB,
      name: 'Permitted org B rule set',
      timezone: 'Europe/Warsaw',
    }))
    expect(allowed.status).toBe(201)
    expect(commandBusExecuteMock).toHaveBeenCalledTimes(1)
  })

  it('fails closed with 403 and reports telemetry on POST /api/planner/availability-rule-sets when rbacService is unregistered or throws', async () => {
    rbacRegistered = false
    const unregistered = await postRuleSet(makeRequest('availability-rule-sets', {
      tenantId,
      organizationId: orgA,
      name: 'Unregistered RBAC rule set',
      timezone: 'Europe/Warsaw',
    }))
    expect(unregistered.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.any(Error),
      { module: 'planner', code: 'planner.availability_access_check_failed' },
    )

    reportErrorMock.mockClear()
    rbacRegistered = true
    userHasAllFeaturesMock.mockRejectedValueOnce(new Error('RBAC lookup failed'))
    const thrown = await postRuleSet(makeRequest('availability-rule-sets', {
      tenantId,
      organizationId: orgA,
      name: 'Throwing RBAC rule set',
      timezone: 'Europe/Warsaw',
    }))
    expect(thrown.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
    expect(reportErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'RBAC lookup failed' }),
      { module: 'planner', code: 'planner.availability_access_check_failed' },
    )
  })

  it('checks PUT and DELETE /api/planner/availability against the loaded rule organization', async () => {
    const ruleId = '77777777-7777-4777-8777-777777777777'
    ruleRecords = [
      {
        id: ruleId,
        tenantId,
        organizationId: orgA,
        subjectType: 'member',
        subjectId: colleagueMemberA,
        kind: 'availability',
        deletedAt: null,
      },
    ]
    selectedOrgId = orgA

    const putDenied = await putRule(makeRequest('availability', {
      id: ruleId,
      note: 'Updated note',
    }, 'PUT'))
    expect(putDenied.status).toBe(403)

    const deleteDenied = await deleteRule(makeRequest(`availability?id=${ruleId}`, undefined, 'DELETE'))
    expect(deleteDenied.status).toBe(403)
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('denies both writes for missing records with no managed target', async () => {
    const id = '77777777-7777-4777-8777-777777777777'
    selectedOrgId = orgA
    hasEmployeeRole = false
    const put = await putRule(makeRequest('availability', { id, note: 'Example' }, 'PUT'))
    const remove = await deleteRule(makeRequest('availability?id=' + id, undefined, 'DELETE'))
    expect([put.status, remove.status]).toEqual([403, 403])
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('permits a scoped planner API key without granting self-service', async () => {
    const key = { auth: { sub: 'api_key:key', isApiKey: true, tenantId, orgId: orgA }, container: container as never }
    await expect(staffResolveAvailabilityWriteAccess({ ...key, selectedOrganizationId: orgB })).resolves.toMatchObject({ canManageAll: true })
    await expect(staffResolveAvailabilityWriteAccess({ ...key, selectedOrganizationId: orgA })).resolves.toMatchObject({ canManageAll: false, canManageSelf: false })
  })

  it('fails closed on StaffTeamMember lookup when organizationId is null', async () => {
    memberRecords = [
      { id: selfMemberA, userId: actorId, tenantId, organizationId: orgA, deletedAt: null },
    ]
    const access = await staffResolveAvailabilityWriteAccess({
      container: container as never,
      auth: { sub: actorId, tenantId, orgId: null } as never,
      selectedOrganizationId: null,
      organizationId: null,
    })
    expect(access.canManageAll).toBe(false)
    expect(access.canManageSelf).toBe(false)
    expect(access.memberId).toBeNull()
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
  })
})
