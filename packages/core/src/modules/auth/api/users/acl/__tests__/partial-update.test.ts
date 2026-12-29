/** @jest-environment node */

import { User } from '@open-mercato/core/modules/auth/data/entities'
import { PUT } from '../route'

const ACTOR_TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ACTOR_USER_ID = '123e4567-e89b-12d3-a456-426614174002'
const TARGET_USER_ID = '123e4567-e89b-12d3-a456-426614174003'
const ACME_ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174010'

const mockGetAuthFromRequest = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockDeleteByTags = jest.fn()

type StoredAcl = {
  id: string
  isSuperAdmin: boolean
  featuresJson: string[]
  organizationsJson: string[] | null
  updatedAt: Date | null
}

let storedAcl: StoredAcl | null = null

const mockEm = {
  findOne: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  remove: jest.fn(),
}

const mockRbacService = {
  loadAcl: jest.fn(),
  invalidateUserCache: jest.fn(),
}

const mockCommandBus = { execute: jest.fn(async () => ({ result: null, logEntry: null })) }

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') return mockRbacService
    if (token === 'cache') return { deleteByTags: mockDeleteByTags }
    if (token === 'commandBus') return mockCommandBus
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((...args: unknown[]) => mockFindOneWithDecryption(...args)),
  findWithDecryption: jest.fn((...args: unknown[]) => mockFindWithDecryption(...args)),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: 'org-1',
    filterIds: ['org-1'],
    allowedIds: null,
    tenantId: '123e4567-e89b-12d3-a456-426614174001',
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLockWithGuards: jest.fn(async () => {}),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => {
  const { createFallbackTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
  return {
    resolveTranslations: jest.fn(async () => ({ translate: createFallbackTranslator({}) })),
  }
})

function putRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/auth/users/acl', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

type CommandInput = {
  isSuperAdmin: boolean
  features: string[]
  organizations: string[] | null
  clear: boolean
}

function commandInput(): CommandInput {
  const [, options] = mockCommandBus.execute.mock.calls[0] as unknown as [string, { input: CommandInput }]
  return options.input
}

describe('user ACL partial updates', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    storedAcl = null
    mockGetAuthFromRequest.mockResolvedValue({
      sub: ACTOR_USER_ID,
      tenantId: ACTOR_TENANT_ID,
      orgId: 'org-1',
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === User) return { id: TARGET_USER_ID, tenantId: ACTOR_TENANT_ID, organizationId: 'org-1' }
      return null
    })
    mockFindWithDecryption.mockResolvedValue([])
    mockRbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['auth.acl.manage', 'dashboards.view'],
      organizations: null,
    })
    // `isUserEffectivelySuperAdmin` probes with `isSuperAdmin: true`; every other
    // lookup is the route loading the target user's stored ACL row.
    mockEm.findOne.mockImplementation((_entity: unknown, filter: Record<string, unknown>) => (
      filter?.isSuperAdmin === true ? null : storedAcl
    ))
    mockEm.create.mockImplementation((_entity: unknown, values: Record<string, unknown>) => ({ ...values }))
  })

  it('preserves the stored feature grant when only organizations are submitted', async () => {
    storedAcl = {
      id: 'acl-1',
      isSuperAdmin: false,
      featuresJson: ['dashboards.view'],
      organizationsJson: null,
      updatedAt: null,
    }

    const res = await PUT(putRequest({
      userId: TARGET_USER_ID,
      organizations: [ACME_ORGANIZATION_ID],
    }))

    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true, sanitized: false, updatedAt: null, actionLogId: null })
    expect(commandInput()).toMatchObject({
      isSuperAdmin: false,
      features: ['dashboards.view'],
      organizations: [ACME_ORGANIZATION_ID],
      clear: false,
    })
  })

  it('rejects a partial update when the preserved feature is outside the actor grant', async () => {
    storedAcl = {
      id: 'acl-1',
      isSuperAdmin: false,
      featuresJson: ['catalog.manage'],
      organizationsJson: null,
      updatedAt: null,
    }

    const res = await PUT(putRequest({
      userId: TARGET_USER_ID,
      organizations: [ACME_ORGANIZATION_ID],
    }))

    expect(res.status).toBe(403)
    await expect(res.json()).resolves.toEqual({ error: 'Cannot grant feature catalog.manage.' })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('preserves the stored organization scope when only features are submitted', async () => {
    storedAcl = {
      id: 'acl-1',
      isSuperAdmin: false,
      featuresJson: ['dashboards.view'],
      organizationsJson: [ACME_ORGANIZATION_ID],
      updatedAt: null,
    }

    const res = await PUT(putRequest({
      userId: TARGET_USER_ID,
      features: ['auth.acl.manage'],
    }))

    expect(res.status).toBe(200)
    expect(commandInput()).toMatchObject({
      features: ['auth.acl.manage'],
      organizations: [ACME_ORGANIZATION_ID],
      clear: false,
    })
  })

  it('rejects an organization scope that would leave the user without any feature grant', async () => {
    const res = await PUT(putRequest({
      userId: TARGET_USER_ID,
      organizations: [ACME_ORGANIZATION_ID],
    }))

    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({
      error: expect.stringContaining('at least one feature override'),
    })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('still clears the override when every dimension is explicitly emptied', async () => {
    storedAcl = {
      id: 'acl-1',
      isSuperAdmin: false,
      featuresJson: ['dashboards.view'],
      organizationsJson: [ACME_ORGANIZATION_ID],
      updatedAt: null,
    }

    const res = await PUT(putRequest({
      userId: TARGET_USER_ID,
      features: [],
      organizations: null,
    }))

    expect(res.status).toBe(200)
    expect(commandInput()).toMatchObject({ features: [], organizations: null, clear: true })
  })

  // `[]` and `['__all__']` both mean "every organization" at authorization time
  // (`rbacService`), so clearing the last organization checkbox in the ACL editor
  // must still delete the override rather than trip the restriction guard.
  it.each([
    ['an empty organization list', [] as string[]],
    ['an explicit all-organizations list', ['__all__']],
  ])('clears the override when features are emptied alongside %s', async (_label, organizations) => {
    storedAcl = {
      id: 'acl-1',
      isSuperAdmin: false,
      featuresJson: ['dashboards.view'],
      organizationsJson: [ACME_ORGANIZATION_ID],
      updatedAt: null,
    }

    const res = await PUT(putRequest({
      userId: TARGET_USER_ID,
      features: [],
      organizations,
    }))

    expect(res.status).toBe(200)
    expect(commandInput()).toMatchObject({ features: [], organizations, clear: true })
  })

  it('keeps an omitted super admin flag intact', async () => {
    mockRbacService.loadAcl.mockResolvedValue({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })
    storedAcl = {
      id: 'acl-1',
      isSuperAdmin: true,
      featuresJson: [],
      organizationsJson: null,
      updatedAt: null,
    }

    const res = await PUT(putRequest({
      userId: TARGET_USER_ID,
      organizations: [ACME_ORGANIZATION_ID],
    }))

    expect(res.status).toBe(200)
    expect(commandInput()).toMatchObject({
      isSuperAdmin: true,
      organizations: [ACME_ORGANIZATION_ID],
      clear: false,
    })
  })
})
