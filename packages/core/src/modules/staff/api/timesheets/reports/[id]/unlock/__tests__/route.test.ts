/** @jest-environment node */
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import { registerApiInterceptors } from '@open-mercato/shared/lib/crud/interceptor-registry'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '99999999-9999-4999-8999-999999999999'
const homeOrgA = '22222222-2222-4222-8222-222222222222'
const selectedOrgB = '44444444-4444-4444-8444-444444444444'
const userId = '33333333-3333-4333-8333-333333333333'
const reportId = '55555555-5555-4555-8555-555555555555'

const commandExecuteSpy = jest.fn()
const userHasAllFeaturesSpy = jest.fn()
const getGrantedFeaturesSpy = jest.fn()
let featureRejectedScope = false

const container = {
  hasRegistration: (name: string) => name === 'commandBus' || name === 'rbacService' || name === 'em',
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return { execute: commandExecuteSpy }
    if (name === 'rbacService') {
      return {
        userHasAllFeatures: userHasAllFeaturesSpy,
        getGrantedFeatures: getGrantedFeaturesSpy,
      }
    }
    if (name === 'em') return {}
    throw new Error(`[internal] Unexpected container resolve: ${name}`)
  }),
}

let reportContextValue: Record<string, unknown>

jest.mock('../../../shared', () => ({
  resolveReportRequestContext: jest.fn(async () => reportContextValue),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  isSelectionRejectedByFeatureScope: jest.fn(() => featureRejectedScope),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string, fallback?: string) => fallback ?? key,
    t: (key: string, fallback?: string) => fallback ?? key,
  })),
}))

import { POST } from '../route'
import { staffTimeReportCommandIds } from '../../../../../../commands/timesheets-reports'

const unlockRequest = (reason = 'Correction requested by finance') =>
  new Request(`http://localhost/api/staff/timesheets/reports/${reportId}/unlock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reason }),
  })

describe('POST /api/staff/timesheets/reports/[id]/unlock organization scope', () => {
  beforeEach(() => {
    registerMutationGuards([])
    registerApiInterceptors([])
    commandExecuteSpy.mockReset()
    commandExecuteSpy.mockResolvedValue({
      result: {
        reportId,
        unlockedEntryCount: 2,
        transferredLockCount: 0,
      },
      logEntry: null,
    })
    userHasAllFeaturesSpy.mockReset()
    userHasAllFeaturesSpy.mockResolvedValue(true)
    getGrantedFeaturesSpy.mockReset()
    getGrantedFeaturesSpy.mockResolvedValue(['staff.timesheets.reports.unlock'])
    featureRejectedScope = false
    reportContextValue = {
      container,
      auth: { sub: userId, tenantId: tenantA, orgId: homeOrgA },
      organizationScope: {
        tenantId: tenantA,
        selectedId: selectedOrgB,
        filterIds: [selectedOrgB],
        allowedIds: [homeOrgA, selectedOrgB],
      },
      tenantId: tenantA,
      organizationId: selectedOrgB,
      reportId,
      translate: (_key: string, fallback: string) => fallback,
      grantedFeatures: ['staff.timesheets.reports.unlock'],
      canSeeMoney: true,
    }
  })

  afterAll(() => {
    registerMutationGuards([])
    registerApiInterceptors([])
  })

  it('passes authorized filterIds and selectedOrganizationId to commandBus without falling back to raw auth.orgId', async () => {
    const response = await POST(unlockRequest())

    expect(response.status).toBe(200)
    expect(commandExecuteSpy).toHaveBeenCalledTimes(1)
    const [commandId, payload] = commandExecuteSpy.mock.calls[0] as [
      string,
      { input: { id: string; reason: string }; ctx: CommandRuntimeContext },
    ]
    expect(commandId).toBe(staffTimeReportCommandIds.unlock)
    expect(payload.input).toEqual({ id: reportId, reason: 'Correction requested by finance' })
    expect(payload.ctx.selectedOrganizationId).toBe(selectedOrgB)
    expect(payload.ctx.organizationIds).toEqual([selectedOrgB])
    expect(userHasAllFeaturesSpy).toHaveBeenCalledWith(userId, ['staff.timesheets.reports.unlock'], {
      tenantId: tenantA,
      organizationId: selectedOrgB,
    })
  })

  it('passes organizationIds: null when organizationScope.filterIds is null instead of falling back to [auth.orgId]', async () => {
    reportContextValue = {
      ...reportContextValue,
      organizationScope: {
        tenantId: tenantA,
        selectedId: selectedOrgB,
        filterIds: null,
        allowedIds: null,
      },
      organizationId: selectedOrgB,
    }

    const response = await POST(unlockRequest())

    expect(response.status).toBe(200)
    expect(commandExecuteSpy).toHaveBeenCalledTimes(1)
    const [, payload] = commandExecuteSpy.mock.calls[0] as [string, { ctx: CommandRuntimeContext }]
    expect(payload.ctx.selectedOrganizationId).toBe(selectedOrgB)
    expect(payload.ctx.organizationIds).toBeNull()
  })

  it('returns 422 organization_selection_invalid without clearing cookie when selectionRejected is true', async () => {
    reportContextValue = {
      ...reportContextValue,
      organizationScope: {
        tenantId: tenantA,
        selectedId: null,
        filterIds: [homeOrgA],
        allowedIds: [homeOrgA],
        selectionRejected: true,
      },
      organizationId: homeOrgA,
    }

    const response = await POST(unlockRequest())

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(commandExecuteSpy).not.toHaveBeenCalled()
  })

  it('returns 403 when selectionRejected is caused by feature scope', async () => {
    featureRejectedScope = true
    reportContextValue = {
      ...reportContextValue,
      organizationScope: {
        tenantId: tenantA,
        selectedId: null,
        filterIds: [],
        allowedIds: [homeOrgA],
        selectionRejected: true,
      },
      organizationId: homeOrgA,
    }

    const response = await POST(unlockRequest())

    expect(response.status).toBe(403)
    expect(commandExecuteSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['empty allowedIds', { tenantId: tenantA, selectedId: null, filterIds: [], allowedIds: [] }],
    ['empty filterIds', { tenantId: tenantA, selectedId: null, filterIds: [], allowedIds: [homeOrgA] }],
    ['cross-tenant mismatch', { tenantId: tenantB, selectedId: selectedOrgB, filterIds: [selectedOrgB], allowedIds: [selectedOrgB] }],
    ['missing scope tenant', { tenantId: null, selectedId: selectedOrgB, filterIds: [selectedOrgB], allowedIds: [selectedOrgB] }],
  ])('rejects with 403 on %s without invoking commandBus', async (_label, scope) => {
    reportContextValue = {
      ...reportContextValue,
      organizationScope: scope,
    }

    const response = await POST(unlockRequest())

    expect(response.status).toBe(403)
    expect(commandExecuteSpy).not.toHaveBeenCalled()
  })

  it('returns 403 when caller lacks staff.timesheets.reports.unlock in the authorized organization', async () => {
    userHasAllFeaturesSpy.mockResolvedValue(false)

    const response = await POST(unlockRequest())

    expect(response.status).toBe(403)
    expect(commandExecuteSpy).not.toHaveBeenCalled()
  })
})
