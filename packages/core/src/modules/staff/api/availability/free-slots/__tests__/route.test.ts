import { randomUUID } from 'node:crypto'

const mockFind = jest.fn()
const mockScope = jest.fn()
const mockFeatures = jest.fn()
const mockLoad = jest.fn()

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'rbacService') return { resolveFeatureOrganizationAccess: mockFeatures }
      if (key === 'em') return { fork: () => ({}) }
      return {}
    },
  })),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((...args: unknown[]) => mockFind(...args)),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => null),
}))
jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn((...args: unknown[]) => mockScope(...args)),
}))
jest.mock('../../../../lib/freeSlots', () => ({
  ...jest.requireActual('../../../../lib/freeSlots'),
  loadFreeSlotBlockers: jest.fn((...args: unknown[]) => mockLoad(...args)),
}))

import { GET, metadata } from '../route'

const tenantId = randomUUID()
const organizationId = randomUUID()
const otherOrganizationId = randomUUID()
const userId = randomUUID()
const auth = { sub: randomUUID(), orgId: organizationId, tenantId }

function request(overrides: Record<string, string> = {}) {
  const query = new URLSearchParams({
    userId,
    from: '2026-12-22T09:00:00Z',
    to: '2026-12-22T11:00:00Z',
    includePast: 'true',
    ...overrides,
  })
  return new Request(`http://localhost/api/staff/availability/free-slots?${query}`)
}

beforeEach(() => {
  mockScope.mockReset().mockResolvedValue({ tenantId, selectedId: organizationId, filterIds: [organizationId, otherOrganizationId] })
  mockFind.mockReset().mockResolvedValue([{ id: organizationId }, { id: otherOrganizationId }])
  mockFeatures.mockReset().mockResolvedValue({
    filterOrganizationIds: (organizations: Array<{ id: string }>) => organizations.map((organization) => organization.id).filter((id) => id === organizationId),
  })
  mockLoad.mockReset().mockResolvedValue({
    blockers: [{ start: Date.parse('2026-12-22T09:30:00Z'), end: Date.parse('2026-12-22T10:00:00Z'), kind: 'appointment', source: 'staff' }],
    hasStaffProfile: true,
    hasWorkingHours: true,
    calendarChecked: true,
    resourceFound: false,
  })
})

describe('GET /api/staff/availability/free-slots', () => {
  it('requires the availability feature', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['staff.availability.view'] })
  })

  it('rejects unauthenticated calls', async () => {
    const response = await GET(request())
    expect(response.status).toBe(401)
  })

  it('validates the query', async () => {
    const response = await GET(request({ to: '2027-03-01T00:00:00Z' }), { auth })
    expect(response.status).toBe(400)
  })

  it('returns free slots with busy periods subtracted, without busy details', async () => {
    const response = await GET(request(), { auth })
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.slots).toEqual([
      { start: '2026-12-22T09:00:00.000Z', end: '2026-12-22T09:30:00.000Z' },
      { start: '2026-12-22T10:00:00.000Z', end: '2026-12-22T10:30:00.000Z' },
      { start: '2026-12-22T10:30:00.000Z', end: '2026-12-22T11:00:00.000Z' },
    ])
    expect(body.busy).toEqual([{ start: '2026-12-22T09:30:00.000Z', end: '2026-12-22T10:00:00.000Z', kind: 'appointment' }])
    expect(body).toMatchObject({ organizationId, slotMinutes: 30, stepMinutes: 30, calendarChecked: true, truncated: false })
    expect(mockLoad).toHaveBeenCalledWith(expect.objectContaining({
      tenantId,
      organizationId,
      busyOrganizationIds: [organizationId],
      userId,
    }))
  })

  it('refuses organizations outside the feature scope', async () => {
    const response = await GET(request({ organizationId: otherOrganizationId }), { auth })
    expect(response.status).toBe(403)
    expect(mockLoad).not.toHaveBeenCalled()
  })

  it('returns 404 for an unknown resource', async () => {
    const response = await GET(request({ resourceId: randomUUID() }), { auth })
    expect(response.status).toBe(404)
  })

  it('requires an organization when none is selected', async () => {
    mockScope.mockResolvedValue({ tenantId, selectedId: null, filterIds: null })
    const response = await GET(request(), { auth: { ...auth, orgId: null } })
    expect(response.status).toBe(400)
  })
})
