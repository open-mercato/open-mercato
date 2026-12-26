/** @jest-environment node */
const mockRbac = {
  userHasAllFeatures: jest.fn(),
  getGrantedFeatures: jest.fn(async () => []),
}

const mockProjectRow = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Cart migration',
  code: 'CART',
  color: null,
  customerSnapshot: null,
  hourlyRate: '1234567890123456789.1200',
  currencyCode: 'KWD',
  budgetKind: 'amount',
  budgetValue: '5000',
  budgetWarnAtPercent: null,
}

const mockFindMemberships = jest.fn(async () => [{ timeProjectId: mockProjectRow.id }])
const mockTodayEntries = jest.fn((options: { offset: number; limit: number }) => [] as unknown[])

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const em = {
      fork: () => em,
      find: mockFindMemberships,
      getConnection: () => ({ execute: async () => [{}] }),
    }
    return {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') {
          return mockRbac
        }
        throw new Error(`[internal] ${name} is not registered`)
      },
    }
  },
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: async () => ({ tenantId: 'tenant-1' }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: () => 'org-1',
}))

jest.mock('../../_shared/withTimesheetInterceptors', () => {
  const { NextResponse } = jest.requireActual('next/server')
  return {
    readSearchParamsRecord: () => ({}),
    runTimesheetInterceptors: async () => ({
      ok: true,
      session: { respond: (status: number, body: unknown) => NextResponse.json(body, { status }) },
    }),
  }
})

jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const entities = jest.requireActual('../../../../data/entities')
  return {
    findOneWithDecryption: async () => ({ id: 'member-1', displayName: 'Ada L.' }),
    findWithDecryption: async (_em: unknown, entity: unknown, _where: unknown, options?: { offset: number; limit: number }) => {
      if (entity === entities.StaffTimeProject) return [mockProjectRow]
      if (entity === entities.StaffTimeEntry && options?.offset != null) return mockTodayEntries(options)
      return []
    },
  }
})

jest.mock('../../../../lib/timesheets-projects/computeProjectFinancials', () => ({
  computeProjectFinancials: async () => new Map(),
  resolveProjectAmountDecimalPlaces: async () => ({}),
}))

import { GET } from '../route'

type MyWorkProject = {
  hourlyRate?: number | null
  hourlyRateExact?: string | null
  currencyCode?: string | null
  budget: { kind: string } | null
}

async function loadProject(): Promise<MyWorkProject> {
  const response = await GET(new Request('http://localhost/api/staff/timesheets/my-work'))
  expect(response.status).toBe(200)
  const body = (await response.json()) as { projects: MyWorkProject[] }
  expect(body.projects).toHaveLength(1)
  return body.projects[0]
}

describe('GET /api/staff/timesheets/my-work project money', () => {
  beforeEach(() => {
    mockRbac.userHasAllFeatures.mockReset()
  })

  it('bounds active membership reads and returns the complete day across decryption batches', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    const entries = Array.from({ length: 101 }, (_, index) => ({ id: String(index), date: '2026-01-01' }))
    mockTodayEntries.mockImplementationOnce(({ offset, limit }) => entries.slice(offset, offset + limit))
      .mockImplementationOnce(({ offset, limit }) => entries.slice(offset, offset + limit))
    const response = await GET(new Request('http://localhost/api/staff/timesheets/my-work'))
    expect((await response.json()).entries).toHaveLength(101)
    expect(mockFindMemberships).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      staffMemberId: 'member-1', assignedStartDate: { $lte: expect.any(Date) }, $or: expect.any(Array),
    }), expect.objectContaining({ fields: ['timeProjectId'], limit: 50 }))
    expect(mockTodayEntries).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 100, limit: 100 }))
  })

  it('publishes the exact hourly rate beside the float for a holder of the rates feature', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(true)
    const project = await loadProject()
    expect(project).toMatchObject({
      hourlyRate: 1234567890123456789.12,
      hourlyRateExact: '1234567890123456789.12',
      currencyCode: 'KWD',
    })
  })

  it('omits the exact hourly rate with the float for a caller without the rates feature', async () => {
    mockRbac.userHasAllFeatures.mockResolvedValue(false)
    const project = await loadProject()
    expect(project).not.toHaveProperty('hourlyRate')
    expect(project).not.toHaveProperty('hourlyRateExact')
    expect(project).not.toHaveProperty('currencyCode')
  })

  it('returns the project with money hidden when the rates feature check fails', async () => {
    mockRbac.userHasAllFeatures.mockRejectedValue(new Error('[internal] RBAC unavailable'))

    const project = await loadProject()

    expect(project).not.toHaveProperty('hourlyRate')
    expect(project).not.toHaveProperty('hourlyRateExact')
    expect(project).not.toHaveProperty('currencyCode')
    expect(project.budget).toBeNull()
  })
})
