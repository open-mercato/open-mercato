/** @jest-environment node */

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const subjectId = '33333333-3333-4333-8333-333333333333'
const actorId = '44444444-4444-4444-8444-444444444444'

const commandBusExecuteMock = jest.fn()
const findWithDecryptionMock = jest.fn()

const container = {
  resolve: jest.fn((name: string) => {
    if (name === 'commandBus') return { execute: (...args: unknown[]) => commandBusExecuteMock(...args) }
    if (name === 'em') return {}
    throw new Error(`Unexpected container resolve: ${name}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => container),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => ({ sub: actorId, tenantId, orgId: organizationId })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({ selectedId: organizationId, filterIds: [organizationId] })),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string) => key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('../access', () => {
  const actual = jest.requireActual('../access')
  return {
    ...actual,
    assertAvailabilityWriteAccess: jest.fn(async () => ({
      canManageAll: false,
      canManageSelf: true,
      canManageUnavailability: false,
      memberId: subjectId,
      tenantId,
      organizationId,
    })),
  }
})

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-service', () => ({
  resolveCrudMutationGuardService: () => null,
}))

import { POST as replaceDateSpecific } from '../availability-date-specific'
import {
  PLANNER_DATE_SPECIFIC_MAX_DATES,
  PLANNER_DATE_SPECIFIC_MAX_WINDOWS,
} from '../../data/validators'

function makeRequest(body: unknown): Request {
  return new Request('http://localhost/api/planner/availability-date-specific', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/planner/availability-date-specific input bounds', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findWithDecryptionMock.mockResolvedValue([])
    commandBusExecuteMock.mockResolvedValue({ logEntry: null })
  })

  it('rejects more than 366 dates (including duplicates) before protected-date reads or command execution', async () => {
    const dates = Array.from({ length: PLANNER_DATE_SPECIFIC_MAX_DATES + 1 }, () => '2026-06-15')
    const response = await replaceDateSpecific(makeRequest({
      subjectType: 'member',
      subjectId,
      timezone: 'UTC',
      dates,
      windows: [{ start: '09:00', end: '12:00' }],
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'planner.availability.errors.dateSpecificReplacementLimit' })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('rejects more than 24 windows even for unavailability before protected-date reads or command execution', async () => {
    const windows = Array.from({ length: PLANNER_DATE_SPECIFIC_MAX_WINDOWS + 1 }, (_window, index) => ({
      start: `${String(Math.min(index, 23)).padStart(2, '0')}:00`,
      end: `${String(Math.min(index, 23)).padStart(2, '0')}:30`,
    }))
    const response = await replaceDateSpecific(makeRequest({
      subjectType: 'member',
      subjectId,
      timezone: 'UTC',
      dates: ['2026-06-15'],
      kind: 'unavailability',
      windows,
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'planner.availability.errors.dateSpecificReplacementLimit' })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })

  it('admits boundary requests with 24 windows on a single date', async () => {
    const windows = Array.from({ length: PLANNER_DATE_SPECIFIC_MAX_WINDOWS }, (_window, index) => ({
      start: `${String(index).padStart(2, '0')}:00`,
      end: `${String(index).padStart(2, '0')}:30`,
    }))
    const response = await replaceDateSpecific(makeRequest({
      subjectType: 'member',
      subjectId,
      timezone: 'UTC',
      dates: ['2026-06-15'],
      windows,
    }))

    expect(response.status).toBe(200)
    expect(commandBusExecuteMock).toHaveBeenCalledWith('planner.availability.date-specific.replace', expect.anything())
  })

  it('rejects requests exceeding 1500 generated rules before protected-date reads or command execution', async () => {
    const dates = Array.from({ length: PLANNER_DATE_SPECIFIC_MAX_DATES }, (_date, index) => (
      new Date(Date.UTC(2028, 0, index + 1)).toISOString().slice(0, 10)
    ))
    const windows = [
      { start: '08:00', end: '09:00' },
      { start: '10:00', end: '11:00' },
      { start: '12:00', end: '13:00' },
      { start: '14:00', end: '15:00' },
      { start: '16:00', end: '17:00' },
    ]
    const response = await replaceDateSpecific(makeRequest({
      subjectType: 'member',
      subjectId,
      timezone: 'UTC',
      dates,
      windows,
    }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'planner.availability.errors.dateSpecificReplacementLimit' })
    expect(findWithDecryptionMock).not.toHaveBeenCalled()
    expect(commandBusExecuteMock).not.toHaveBeenCalled()
  })
})
