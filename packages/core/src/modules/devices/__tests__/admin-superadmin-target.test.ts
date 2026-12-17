/** @jest-environment node */
import { NextResponse } from 'next/server'
import { RoleAcl, User, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { UserDevice } from '../data/entities'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG = '22222222-2222-4222-8222-222222222222'
const ADMIN = '33333333-3333-4333-8333-333333333333'
const SUPER_ADMIN_USER = '44444444-4444-4444-8444-444444444444'
const EMPLOYEE = '55555555-5555-4555-8555-555555555555'
const DEVICE_ROW_ID = '66666666-6666-4666-8666-666666666666'

const mockGetAuthFromRequest = jest.fn()
const mockExecuteRegister = jest.fn()
const mockExecuteUpdate = jest.fn()
const mockExecuteDeactivate = jest.fn()
const mockLoadAcl = jest.fn()
let mockDevice: Record<string, unknown> | null = null
let mockSuperAdminUserIds = new Set<string>()

const mockUsers = new Map<string, Record<string, unknown>>(
  [ADMIN, SUPER_ADMIN_USER, EMPLOYEE].map((id) => [id, { id, tenantId: TENANT, organizationId: ORG, deletedAt: null }]),
)

function mockUserIdOf(where: Record<string, unknown>): string | null {
  const ref = where.user
  if (typeof ref === 'string') return ref
  if (ref && typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string') return (ref as { id: string }).id
  return null
}

const mockEm = {
  findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === User) return mockUsers.get(String(where.id)) ?? null
    if (entity === UserAcl) {
      const userId = mockUserIdOf(where)
      return userId && mockSuperAdminUserIds.has(userId) && where.isSuperAdmin === true
        ? { user: userId, tenantId: TENANT, isSuperAdmin: true }
        : null
    }
    if (entity === RoleAcl) return null
    throw new Error(`unexpected findOne entity ${String((entity as { name?: string })?.name)}`)
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (name: string) => {
      if (name === 'em') return mockEm
      if (name === 'rbacService') return { loadAcl: mockLoadAcl }
      throw new Error(`unexpected dependency ${name}`)
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (key: string) => key,
    t: (key: string) => key,
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
    if (entity === UserDevice) return mockDevice
    if (entity === User) return mockUsers.get(String(where.id)) ?? null
    return null
  }),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: ORG,
    filterIds: [ORG],
    allowedIds: null,
    tenantId: TENANT,
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeFilter', () => ({
  resolveSingleOrganizationIdOrDeny: jest.fn(() => ORG),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScopeGuard', () => ({
  isOrganizationReadAccessAllowed: jest.fn(() => true),
}))

jest.mock('../api/deviceOps', () => ({
  executeRegister: (...args: unknown[]) => mockExecuteRegister(...args),
  executeUpdate: (...args: unknown[]) => mockExecuteUpdate(...args),
  executeDeactivate: (...args: unknown[]) => mockExecuteDeactivate(...args),
}))

import { POST } from '../api/admin/devices/route'
import { DELETE, PUT } from '../api/admin/devices/[id]/route'

function signIn(userId: string, isSuperAdmin: boolean) {
  mockGetAuthFromRequest.mockResolvedValue({ sub: userId, tenantId: TENANT, orgId: ORG, isApiKey: false })
  mockLoadAcl.mockResolvedValue({ isSuperAdmin, features: ['devices.admin'], organizations: null })
}

function registerRequest(userId: string) {
  return new Request('http://localhost/api/devices/admin/devices', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId, deviceId: 'attacker-phone', platform: 'ios', pushToken: 'attacker-token', pushProvider: 'apns' }),
  })
}

function updateRequest() {
  return new Request(`http://localhost/api/devices/admin/devices/${DEVICE_ROW_ID}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pushToken: 'attacker-token', pushProvider: 'apns' }),
  })
}

function deviceOwnedBy(userId: string) {
  return { id: DEVICE_ROW_ID, tenantId: TENANT, organizationId: ORG, userId, deviceId: 'phone-1', deletedAt: null }
}

async function putDevice() {
  return PUT(updateRequest(), { params: { id: DEVICE_ROW_ID } })
}

async function deleteDevice() {
  const request = new Request(`http://localhost/api/devices/admin/devices/${DEVICE_ROW_ID}`, { method: 'DELETE' })
  return DELETE(request, { params: { id: DEVICE_ROW_ID } })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSuperAdminUserIds = new Set([SUPER_ADMIN_USER])
  mockDevice = null
  mockExecuteRegister.mockResolvedValue(NextResponse.json({ id: DEVICE_ROW_ID, deviceId: 'attacker-phone', revived: false }))
  mockExecuteUpdate.mockResolvedValue(NextResponse.json({ ok: true }))
  mockExecuteDeactivate.mockResolvedValue(NextResponse.json({ ok: true }))
})

describe('POST /api/devices/admin/devices — super-admin targets', () => {
  it('rejects a non-super-admin registering a device for a super administrator', async () => {
    signIn(ADMIN, false)

    const response = await POST(registerRequest(SUPER_ADMIN_USER))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'devices.errors.superadmin_target_forbidden' })
    expect(mockExecuteRegister).not.toHaveBeenCalled()
  })

  it('lets a super administrator register a device for another super administrator', async () => {
    signIn(ADMIN, true)

    const response = await POST(registerRequest(SUPER_ADMIN_USER))

    expect(response.status).toBe(200)
    expect(mockExecuteRegister).toHaveBeenCalledTimes(1)
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({ userId: SUPER_ADMIN_USER, tenantId: TENANT })
  })

  it('still lets a non-super-admin register a device for an ordinary user', async () => {
    signIn(ADMIN, false)

    const response = await POST(registerRequest(EMPLOYEE))

    expect(response.status).toBe(200)
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({ userId: EMPLOYEE })
  })

  it('never blocks a caller registering their own device', async () => {
    mockSuperAdminUserIds = new Set([ADMIN])
    signIn(ADMIN, false)

    const response = await POST(registerRequest(ADMIN))

    expect(response.status).toBe(200)
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({ userId: ADMIN })
  })
})

describe('PUT /api/devices/admin/devices/:id — super-admin owned devices', () => {
  it('rejects a non-super-admin re-pointing the push token of a super administrator device', async () => {
    signIn(ADMIN, false)
    mockDevice = deviceOwnedBy(SUPER_ADMIN_USER)

    const response = await putDevice()

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'devices.errors.superadmin_target_forbidden' })
    expect(mockExecuteUpdate).not.toHaveBeenCalled()
  })

  it('lets a super administrator update a super administrator device', async () => {
    signIn(ADMIN, true)
    mockDevice = deviceOwnedBy(SUPER_ADMIN_USER)

    const response = await putDevice()

    expect(response.status).toBe(200)
    expect(mockExecuteUpdate).toHaveBeenCalledTimes(1)
  })

  it('still lets a non-super-admin update an ordinary user device', async () => {
    signIn(ADMIN, false)
    mockDevice = deviceOwnedBy(EMPLOYEE)

    const response = await putDevice()

    expect(response.status).toBe(200)
    expect(mockExecuteUpdate).toHaveBeenCalledTimes(1)
  })

  it('never blocks a caller updating their own device', async () => {
    mockSuperAdminUserIds = new Set([ADMIN])
    signIn(ADMIN, false)
    mockDevice = deviceOwnedBy(ADMIN)

    const response = await putDevice()

    expect(response.status).toBe(200)
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockExecuteUpdate).toHaveBeenCalledTimes(1)
  })
})

describe('DELETE /api/devices/admin/devices/:id — super-admin owned devices', () => {
  it('rejects a non-super-admin deactivating a super administrator device', async () => {
    signIn(ADMIN, false)
    mockDevice = deviceOwnedBy(SUPER_ADMIN_USER)

    const response = await deleteDevice()

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'devices.errors.superadmin_target_forbidden' })
    expect(mockExecuteDeactivate).not.toHaveBeenCalled()
  })

  it('lets a super administrator deactivate a super administrator device', async () => {
    signIn(ADMIN, true)
    mockDevice = deviceOwnedBy(SUPER_ADMIN_USER)

    const response = await deleteDevice()

    expect(response.status).toBe(200)
    expect(mockExecuteDeactivate).toHaveBeenCalledTimes(1)
  })

  it('still lets a non-super-admin deactivate an ordinary user device', async () => {
    signIn(ADMIN, false)
    mockDevice = deviceOwnedBy(EMPLOYEE)

    const response = await deleteDevice()

    expect(response.status).toBe(200)
    expect(mockExecuteDeactivate).toHaveBeenCalledTimes(1)
  })

  it('never blocks a caller deactivating their own device', async () => {
    mockSuperAdminUserIds = new Set([ADMIN])
    signIn(ADMIN, false)
    mockDevice = deviceOwnedBy(ADMIN)

    const response = await deleteDevice()

    expect(response.status).toBe(200)
    expect(mockLoadAcl).not.toHaveBeenCalled()
    expect(mockExecuteDeactivate).toHaveBeenCalledTimes(1)
  })
})
