/** @jest-environment node */
import { asValue, createContainer } from 'awilix'
import { NextResponse } from 'next/server'
import { RoleAcl, User, UserAcl } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { UserDevice } from '../data/entities'

const TENANT_A = '11111111-1111-4111-8111-111111111111'
const TENANT_B = '11111111-1111-4111-8111-111111111112'
const ORG_HOME = '22222222-2222-4222-8222-222222222221'
const ORG_SELECTED = '22222222-2222-4222-8222-222222222222'
const ORG_OTHER = '22222222-2222-4222-8222-222222222223'
const ACTOR = '33333333-3333-4333-8333-333333333333'
const SUPER_ADMIN_USER = '44444444-4444-4444-8444-444444444444'
const EMPLOYEE = '55555555-5555-4555-8555-555555555555'
const DEVICE_ROW_ID = '66666666-6666-4666-8666-666666666666'

const mockGetAuthFromRequest = jest.fn()
const mockResolveScope = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn()
const mockExecuteRegister = jest.fn()
const mockExecuteUpdate = jest.fn()
const mockExecuteDeactivate = jest.fn()
const mockLoadAcl = jest.fn()

let mockDevice: Record<string, unknown> | null = null
let mockExistingDevices: Array<Record<string, unknown>> = []
let mockActiveOrganizations = new Map<string, Set<string>>()
let mockSuperAdminUserIds = new Set<string>()
let mockUsers = new Map<string, Record<string, unknown>>()

function mockUserIdOf(where: Record<string, unknown>): string | null {
  const ref = where.user
  if (typeof ref === 'string') return ref
  if (ref && typeof ref === 'object' && typeof (ref as { id?: unknown }).id === 'string') return (ref as { id: string }).id
  return null
}

const mockEm = {
  find: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === UserDevice) {
      return mockExistingDevices.filter((row) =>
        (!where.tenantId || row.tenantId === where.tenantId)
        && (!where.userId || row.userId === where.userId)
        && (!where.deviceId || row.deviceId === where.deviceId),
      )
    }
    throw new Error(`unexpected find entity ${String((entity as { name?: string })?.name)}`)
  }),
  findOne: jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
    if (entity === User) {
      const candidate = mockUsers.get(String(where.id)) ?? null
      if (!candidate) return null
      if (where.tenantId && candidate.tenantId !== where.tenantId) return null
      return candidate
    }
    if (entity === Organization) {
      const tenantOrgs = mockActiveOrganizations.get(String(where.tenant))
      const id = String(where.id)
      return tenantOrgs?.has(id) ? { id } : null
    }
    if (entity === UserAcl) {
      const userId = mockUserIdOf(where)
      return userId && mockSuperAdminUserIds.has(userId) && where.isSuperAdmin === true
        ? { user: userId, tenantId: where.tenantId ?? TENANT_A, isSuperAdmin: true }
        : null
    }
    if (entity === RoleAcl) return null
    throw new Error(`unexpected findOne entity ${String((entity as { name?: string })?.name)}`)
  }),
}

const mockFindOneWithDecryption = jest.fn(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
  if (entity === UserDevice) {
    if (!mockDevice) return null
    if (where.tenantId && mockDevice.tenantId !== where.tenantId) return null
    return mockDevice
  }
  if (entity === User) return mockUsers.get(String(where.id)) ?? null
  return null
})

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
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveScope(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('../api/deviceOps', () => {
  const actual = jest.requireActual('../api/deviceOps')
  return {
    ...actual,
    executeRegister: (...args: unknown[]) => mockExecuteRegister(...args),
    executeUpdate: (...args: unknown[]) => mockExecuteUpdate(...args),
    executeDeactivate: (...args: unknown[]) => mockExecuteDeactivate(...args),
  }
})

import { POST, openApi as adminDevicesOpenApi } from '../api/admin/devices/route'
import { DELETE, GET, PUT } from '../api/admin/devices/[id]/route'
import { assertDeviceAdminCanTargetUser } from '../api/auth'

function signIn(overrides: Record<string, unknown> = {}, aclOverrides: Record<string, unknown> = {}) {
  mockGetAuthFromRequest.mockResolvedValue({
    sub: ACTOR,
    tenantId: TENANT_A,
    orgId: ORG_HOME,
    isApiKey: false,
    isSuperAdmin: false,
    ...overrides,
  })
  mockLoadAcl.mockResolvedValue({
    isSuperAdmin: false,
    features: ['devices.admin'],
    organizations: [ORG_HOME, ORG_SELECTED],
    ...aclOverrides,
  })
}

function postRequest(userId: string, overrides: Record<string, unknown> = {}) {
  return new Request('http://localhost/api/devices/admin/devices', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId,
      deviceId: 'admin-scope-device',
      platform: 'ios',
      pushToken: 'secret-token-value',
      pushProvider: 'apns',
      ...overrides,
    }),
  })
}

function getRequest() {
  return new Request(`http://localhost/api/devices/admin/devices/${DEVICE_ROW_ID}`, { method: 'GET' })
}

function putRequest() {
  return new Request(`http://localhost/api/devices/admin/devices/${DEVICE_ROW_ID}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientAppVersion: '2.0.0' }),
  })
}

function deleteRequest() {
  return new Request(`http://localhost/api/devices/admin/devices/${DEVICE_ROW_ID}`, { method: 'DELETE' })
}

function makeDevice(overrides: Record<string, unknown> = {}) {
  return {
    id: DEVICE_ROW_ID,
    tenantId: TENANT_A,
    organizationId: ORG_SELECTED,
    userId: EMPLOYEE,
    deviceId: 'phone-1',
    platform: 'ios',
    clientAppVersion: '1.0.0',
    osVersion: '18.0',
    pushProvider: 'apns',
    pushTokenUpdatedAt: null,
    lastSeenAt: new Date('2026-08-20T00:00:00.000Z'),
    createdAt: new Date('2026-08-19T00:00:00.000Z'),
    updatedAt: new Date('2026-08-20T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockSuperAdminUserIds = new Set([SUPER_ADMIN_USER])
  mockExistingDevices = []
  mockActiveOrganizations = new Map([
    [TENANT_A, new Set([ORG_HOME, ORG_SELECTED, ORG_OTHER])],
    [TENANT_B, new Set([ORG_OTHER])],
  ])
  mockUsers = new Map<string, Record<string, unknown>>([
    [ACTOR, { id: ACTOR, tenantId: TENANT_A, organizationId: ORG_HOME, deletedAt: null }],
    [EMPLOYEE, { id: EMPLOYEE, tenantId: TENANT_A, organizationId: ORG_SELECTED, deletedAt: null }],
    [SUPER_ADMIN_USER, { id: SUPER_ADMIN_USER, tenantId: TENANT_A, organizationId: ORG_SELECTED, deletedAt: null }],
  ])
  mockDevice = makeDevice()
  mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  mockResolveScope.mockResolvedValue({
    selectedId: ORG_SELECTED,
    filterIds: [ORG_SELECTED],
    allowedIds: [ORG_HOME, ORG_SELECTED],
    tenantId: TENANT_A,
  })
  mockExecuteRegister.mockResolvedValue(NextResponse.json({ id: DEVICE_ROW_ID, deviceId: 'admin-scope-device', revived: false }, { status: 201 }))
  mockExecuteUpdate.mockResolvedValue(NextResponse.json({ ok: true, id: DEVICE_ROW_ID }))
  mockExecuteDeactivate.mockResolvedValue(NextResponse.json({ ok: true }))
})

describe('assertDeviceAdminCanTargetUser — authorized organizationId propagation', () => {
  it('passes explicit authorized organizationId to RBAC instead of raw auth.orgId', async () => {
    const rbacLoadAcl = jest.fn(async () => ({ isSuperAdmin: false, features: ['devices.admin'], organizations: [ORG_SELECTED] }))
    const container = createContainer().register({
      em: asValue(mockEm),
      rbacService: asValue({ loadAcl: rbacLoadAcl }),
    })

    await assertDeviceAdminCanTargetUser({
      container,
      auth: { sub: ACTOR, tenantId: TENANT_A, orgId: ORG_HOME, isApiKey: false },
      actorUserId: ACTOR,
      targetUserId: EMPLOYEE,
      organizationId: ORG_SELECTED,
    })

    expect(rbacLoadAcl).toHaveBeenCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
    })
  })

  it('defaults organizationId to null (never raw auth.orgId) when legacy callers omit organizationId', async () => {
    const rbacLoadAcl = jest.fn(async () => ({ isSuperAdmin: false, features: ['devices.admin'], organizations: null }))
    const container = createContainer().register({
      em: asValue(mockEm),
      rbacService: asValue({ loadAcl: rbacLoadAcl }),
    })

    await assertDeviceAdminCanTargetUser({
      container,
      auth: { sub: ACTOR, tenantId: TENANT_A, orgId: ORG_HOME, isApiKey: false },
      actorUserId: ACTOR,
      targetUserId: EMPLOYEE,
    })

    expect(rbacLoadAcl).toHaveBeenCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: null,
    })
  })
})

describe('devices admin routes — authorized selected organization scope', () => {
  it('POST, PUT, and DELETE pass resolved selected organizationId (not home auth.orgId) to superadmin target check', async () => {
    signIn()

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(201)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
    })
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
      userId: EMPLOYEE,
    })

    const putRes = await PUT(putRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(putRes.status).toBe(200)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
    })

    const delRes = await DELETE(deleteRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(delRes.status).toBe(200)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
    })
  })

  it('derives single allowed organization when selectedId is null and home auth.orgId is outside scope', async () => {
    signIn({ orgId: ORG_HOME })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_SELECTED],
      allowedIds: [ORG_SELECTED],
      tenantId: TENANT_A,
    })

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(201)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
    })
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({
      organizationId: ORG_SELECTED,
    })

    const getRes = await GET(getRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(getRes.status).toBe(200)
  })

  it('fails closed on POST (403) when a restricted multi-org actor has no selected org, while PUT/DELETE use verified device org', async () => {
    signIn({ orgId: ORG_HOME })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_SELECTED, ORG_OTHER],
      allowedIds: [ORG_SELECTED, ORG_OTHER],
      tenantId: TENANT_A,
    })

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(403)
    expect(mockExecuteRegister).not.toHaveBeenCalled()

    const putRes = await PUT(putRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(putRes.status).toBe(200)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
    })

    const delRes = await DELETE(deleteRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(delRes.status).toBe(200)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
    })
  })

  it('derives and verifies targetUser organizationId on fresh __all__ registration instead of leaking raw auth.orgId or null', async () => {
    signIn({ orgId: ORG_HOME })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(201)
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_A,
      organizationId: null,
    })
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({
      tenantId: TENANT_A,
      organizationId: ORG_SELECTED,
      userId: EMPLOYEE,
    })
    expect(mockExecuteRegister.mock.calls[0][0]).toMatchObject({
      organizationId: ORG_SELECTED,
    })
  })

  it('uses null organizationId on fresh __all__ registration only when targetUser has no home organization (never raw auth.orgId)', async () => {
    signIn({ orgId: ORG_HOME })
    mockUsers.set(EMPLOYEE, { id: EMPLOYEE, tenantId: TENANT_A, organizationId: null, deletedAt: null })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(201)
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({
      tenantId: TENANT_A,
      organizationId: null,
      userId: EMPLOYEE,
    })
  })

  it('preserves existing organization key and updates token in place when re-registering an org-scoped device from All organizations', async () => {
    signIn({ orgId: ORG_HOME })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })
    // Existing row belongs to ORG_OTHER (different from both admin home ORG_HOME and target user ORG_SELECTED)
    const storedDevices: Array<Record<string, unknown>> = [
      makeDevice({
        id: DEVICE_ROW_ID,
        tenantId: TENANT_A,
        organizationId: ORG_OTHER,
        userId: EMPLOYEE,
        deviceId: 'admin-scope-device',
        pushToken: 'old-org-token',
        pushProvider: 'apns',
        deletedAt: null,
      }),
    ]
    mockExistingDevices = storedDevices

    // Simulate registerDeviceCommand upsert behavior matching exact (tenantId, organizationId, userId, deviceId)
    mockExecuteRegister.mockImplementationOnce(async (_mctx: unknown, input: Record<string, unknown>) => {
      const existing = storedDevices.find(
        (row) =>
          row.tenantId === input.tenantId
          && (row.organizationId ?? null) === (input.organizationId ?? null)
          && row.userId === input.userId
          && row.deviceId === input.deviceId
          && row.deletedAt == null,
      )
      if (existing) {
        existing.pushToken = input.pushToken
        return NextResponse.json({ id: existing.id, deviceId: existing.deviceId, revived: false }, { status: 201 })
      }
      const created = { id: '77777777-7777-4777-8777-777777777777', ...input, deletedAt: null }
      storedDevices.push(created)
      return NextResponse.json({ id: created.id, deviceId: created.deviceId, revived: false }, { status: 201 })
    })

    const postRes = await POST(postRequest(EMPLOYEE, { pushToken: 'rotated-org-token' }))
    expect(postRes.status).toBe(201)
    expect(await postRes.json()).toEqual({
      id: DEVICE_ROW_ID,
      deviceId: 'admin-scope-device',
      revived: false,
    })
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({
      tenantId: TENANT_A,
      organizationId: ORG_OTHER,
      userId: EMPLOYEE,
      pushToken: 'rotated-org-token',
    })
    expect(storedDevices).toHaveLength(1)
    expect(storedDevices[0]).toMatchObject({
      id: DEVICE_ROW_ID,
      organizationId: ORG_OTHER,
      pushToken: 'rotated-org-token',
    })
  })

  it('preserves organization key when reviving a soft-deleted org-scoped device from All organizations', async () => {
    signIn({ orgId: ORG_HOME })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })
    mockExistingDevices = [
      makeDevice({
        organizationId: ORG_HOME,
        userId: EMPLOYEE,
        deviceId: 'admin-scope-device',
        deletedAt: new Date('2026-08-21T00:00:00.000Z'),
      }),
    ]

    const postRes = await POST(postRequest(EMPLOYEE, { pushToken: 'revived-token' }))
    expect(postRes.status).toBe(201)
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({
      organizationId: ORG_HOME,
      pushToken: 'revived-token',
    })
  })

  it('requires a concrete organization (400 organization_scope_required) when re-registering an ambiguous multi-org device from All organizations', async () => {
    signIn({ orgId: ORG_HOME })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })
    mockExistingDevices = [
      makeDevice({
        id: '66666666-6666-4666-8666-666666666661',
        organizationId: ORG_HOME,
        userId: EMPLOYEE,
        deviceId: 'admin-scope-device',
        deletedAt: null,
      }),
      makeDevice({
        id: '66666666-6666-4666-8666-666666666662',
        organizationId: ORG_SELECTED,
        userId: EMPLOYEE,
        deviceId: 'admin-scope-device',
        deletedAt: null,
      }),
    ]

    const postRes = await POST(postRequest(EMPLOYEE, { pushToken: 'ambiguous-token' }))
    expect(postRes.status).toBe(400)
    expect(await postRes.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockExecuteRegister).not.toHaveBeenCalled()
  })

  it('fails closed with 400 organization_scope_required in All organizations when derived target organization is deleted or missing', async () => {
    signIn({ orgId: ORG_HOME })
    mockActiveOrganizations.set(TENANT_A, new Set([ORG_HOME]))
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(400)
    expect(await postRes.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockExecuteRegister).not.toHaveBeenCalled()
  })

  it('rejects non-superadmin targeting a superadmin in All organizations with 403 before probing existing device rows', async () => {
    signIn({ orgId: ORG_HOME })
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_A,
    })
    mockExistingDevices = [
      makeDevice({ id: '66666666-6666-4666-8666-666666666661', organizationId: ORG_HOME, userId: SUPER_ADMIN_USER, deviceId: 'admin-scope-device' }),
      makeDevice({ id: '66666666-6666-4666-8666-666666666662', organizationId: ORG_SELECTED, userId: SUPER_ADMIN_USER, deviceId: 'admin-scope-device' }),
    ]

    const postRes = await POST(postRequest(SUPER_ADMIN_USER))
    expect(postRes.status).toBe(403)
    expect(await postRes.json()).toEqual({ error: 'devices.errors.superadmin_target_forbidden' })
    expect(mockEm.find).not.toHaveBeenCalled()
    expect(mockExecuteRegister).not.toHaveBeenCalled()
  })

  it('documents 400, 401, 403, 409, and 422 responses with optional code in POST OpenAPI spec', () => {
    const errors = adminDevicesOpenApi.methods?.POST?.errors ?? []
    const byStatus = new Map(errors.map((entry) => [entry.status, entry]))

    expect(byStatus.has(400)).toBe(true)
    expect(byStatus.has(401)).toBe(true)
    expect(byStatus.has(403)).toBe(true)
    expect(byStatus.has(409)).toBe(true)
    expect(byStatus.has(422)).toBe(true)

    expect(byStatus.get(422)?.schema?.safeParse({ error: 'invalid', code: 'organization_selection_invalid' }).success).toBe(true)
    expect(byStatus.get(400)?.schema?.safeParse({ error: 'select org', code: 'organization_scope_required' }).success).toBe(true)
    expect(byStatus.get(403)?.schema?.safeParse({ error: 'denied' }).success).toBe(true)
  })

  it('returns 422 organization_selection_invalid on selectionRejected — clearing cookie on GET only and preserving on writes', async () => {
    signIn()
    mockResolveScope.mockResolvedValue({
      selectedId: ORG_HOME,
      filterIds: [ORG_HOME],
      allowedIds: null,
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    const getRes = await GET(getRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(getRes.status).toBe(422)
    expect(await getRes.json()).toEqual({
      error: 'directory.errors.organizationSelectionInvalid',
      code: 'organization_selection_invalid',
    })
    expect(getRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(getRes.headers.get('set-cookie')).toContain('Max-Age=0')
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(422)
    expect(await postRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(postRes.headers.get('set-cookie')).toBeNull()
    expect(mockExecuteRegister).not.toHaveBeenCalled()

    const putRes = await PUT(putRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(putRes.status).toBe(422)
    expect(await putRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(putRes.headers.get('set-cookie')).toBeNull()
    expect(mockExecuteUpdate).not.toHaveBeenCalled()

    const delRes = await DELETE(deleteRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(delRes.status).toBe(422)
    expect(await delRes.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(delRes.headers.get('set-cookie')).toBeNull()
    expect(mockExecuteDeactivate).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when selectionRejected is caused by feature scope', async () => {
    signIn()
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_HOME],
      tenantId: TENANT_A,
      selectionRejected: true,
    })
    mockIsSelectionRejectedByFeatureScope.mockReturnValue(true)

    for (const response of [
      await GET(getRequest(), { params: { id: DEVICE_ROW_ID } }),
      await POST(postRequest(EMPLOYEE)),
      await PUT(putRequest(), { params: { id: DEVICE_ROW_ID } }),
      await DELETE(deleteRequest(), { params: { id: DEVICE_ROW_ID } }),
    ]) {
      expect(response.status).toBe(403)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockExecuteRegister).not.toHaveBeenCalled()
    expect(mockExecuteUpdate).not.toHaveBeenCalled()
    expect(mockExecuteDeactivate).not.toHaveBeenCalled()
  })

  it('returns 403 without clearing cookie when allowedIds is empty (even if selectionRejected is true)', async () => {
    signIn()
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_A,
      selectionRejected: true,
    })

    for (const response of [
      await GET(getRequest(), { params: { id: DEVICE_ROW_ID } }),
      await POST(postRequest(EMPLOYEE)),
      await PUT(putRequest(), { params: { id: DEVICE_ROW_ID } }),
      await DELETE(deleteRequest(), { params: { id: DEVICE_ROW_ID } }),
    ]) {
      expect(response.status).toBe(403)
      expect(response.headers.get('set-cookie')).toBeNull()
    }
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockExecuteRegister).not.toHaveBeenCalled()
    expect(mockExecuteUpdate).not.toHaveBeenCalled()
    expect(mockExecuteDeactivate).not.toHaveBeenCalled()
  })

  it('returns 403 when filterIds is explicitly empty or scope tenant mismatches for non-superadmin', async () => {
    signIn()
    mockResolveScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_SELECTED],
      tenantId: TENANT_A,
    })

    for (const response of [
      await GET(getRequest(), { params: { id: DEVICE_ROW_ID } }),
      await POST(postRequest(EMPLOYEE)),
      await PUT(putRequest(), { params: { id: DEVICE_ROW_ID } }),
      await DELETE(deleteRequest(), { params: { id: DEVICE_ROW_ID } }),
    ]) {
      expect(response.status).toBe(403)
    }

    mockResolveScope.mockResolvedValue({
      selectedId: ORG_SELECTED,
      filterIds: [ORG_SELECTED],
      allowedIds: [ORG_SELECTED],
      tenantId: TENANT_B,
    })

    for (const response of [
      await GET(getRequest(), { params: { id: DEVICE_ROW_ID } }),
      await POST(postRequest(EMPLOYEE)),
      await PUT(putRequest(), { params: { id: DEVICE_ROW_ID } }),
      await DELETE(deleteRequest(), { params: { id: DEVICE_ROW_ID } }),
    ]) {
      expect(response.status).toBe(403)
    }
  })

  it('allows superadmin operating in a verified switched tenant scope and rejects mismatched scope tenant', async () => {
    signIn({ isSuperAdmin: true, tenantId: TENANT_B, orgId: ORG_HOME }, { isSuperAdmin: true, organizations: null })
    mockUsers.set(EMPLOYEE, { id: EMPLOYEE, tenantId: TENANT_B, organizationId: ORG_OTHER, deletedAt: null })
    mockDevice = makeDevice({ tenantId: TENANT_B, organizationId: ORG_OTHER })
    mockResolveScope.mockResolvedValue({
      selectedId: ORG_OTHER,
      filterIds: [ORG_OTHER],
      allowedIds: null,
      tenantId: TENANT_B,
    })

    const postRes = await POST(postRequest(EMPLOYEE))
    expect(postRes.status).toBe(201)
    expect(mockExecuteRegister.mock.calls[0][1]).toMatchObject({
      tenantId: TENANT_B,
      organizationId: ORG_OTHER,
      userId: EMPLOYEE,
    })
    expect(mockLoadAcl).toHaveBeenLastCalledWith(ACTOR, {
      tenantId: TENANT_B,
      organizationId: ORG_OTHER,
    })

    const getRes = await GET(getRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(getRes.status).toBe(200)

    // Mismatched scope tenant must fail closed even for superadmin auth
    mockResolveScope.mockResolvedValue({
      selectedId: ORG_OTHER,
      filterIds: [ORG_OTHER],
      allowedIds: null,
      tenantId: TENANT_A,
    })
    const mismatchedRes = await GET(getRequest(), { params: { id: DEVICE_ROW_ID } })
    expect(mismatchedRes.status).toBe(403)
  })
})
