/** @jest-environment node */
/**
 * The summary route is the read side of the module cache. What it must never do is
 * let a caller choose the scope: the scope becomes part of the cache key, so a
 * caller-supplied tenant or organization would let one session both populate and
 * read another session's entry.
 */
const TENANT_A = '00000000-0000-4000-8000-00000000000a'
const ORG_A1 = '00000000-0000-4000-8000-0000000000a1'
const ORG_B1 = '00000000-0000-4000-8000-0000000000a2'
const USER_A = '00000000-0000-4000-8000-0000000000b1'

const mockAuth: { value: { sub?: string | null; orgId?: string | null; tenantId?: string | null } | null } = { value: null }
const mockScope: {
  value: {
    selectedId: string | null
    filterIds: string[] | null
    allowedIds: string[] | null
    tenantId: string | null
    selectionRejected?: boolean
  }
} = {
  value: { selectedId: ORG_A1, filterIds: [ORG_A1], allowedIds: [ORG_A1], tenantId: TENANT_A },
}
const mockAuthorizedOrgId: { value: string | null } = { value: ORG_A1 }

const readSummary = jest.fn(async () => ({
  summary: { total: 5, done: 2, open: 3, tenantId: TENANT_A, organizationId: ORG_A1 },
  cacheHit: true,
}))

const resolvedTokens: string[] = []

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(async () => mockAuth.value),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => mockScope.value),
  resolveAuthorizedOrganizationIdForRequest: jest.fn(async () => mockAuthorizedOrgId.value),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      resolvedTokens.push(token)
      return { read: readSummary, invalidate: jest.fn() }
    },
  })),
}))

import { GET, metadata } from '../todos/summary/route'

function buildRequest(): Request {
  return new Request('http://localhost/api/example/todos/summary')
}

describe('example todo summary route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolvedTokens.length = 0
    mockAuth.value = { sub: USER_A, orgId: ORG_A1, tenantId: TENANT_A }
    mockScope.value = { selectedId: ORG_A1, filterIds: [ORG_A1], allowedIds: [ORG_A1], tenantId: TENANT_A }
    mockAuthorizedOrgId.value = ORG_A1
  })

  it('requires authentication and the todo view feature', () => {
    expect(metadata.GET).toEqual({ requireAuth: true, requireFeatures: ['example.todos.view'] })
  })

  it('reads the summary for the session scope through the module DI token', async () => {
    const response = await GET(buildRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ total: 5, done: 2, open: 3, cacheHit: true })
    expect(resolvedTokens).toEqual(['exampleTodoSummaryService'])
    expect(readSummary).toHaveBeenCalledWith({ tenantId: TENANT_A, organizationId: ORG_A1 })
  })

  it('reads the summary for the authorized selected organization rather than home auth.orgId', async () => {
    mockAuth.value = { sub: USER_A, orgId: ORG_A1, tenantId: TENANT_A }
    mockScope.value = { selectedId: ORG_B1, filterIds: [ORG_B1], allowedIds: [ORG_B1], tenantId: TENANT_A }
    mockAuthorizedOrgId.value = ORG_B1

    const response = await GET(buildRequest())

    expect(response.status).toBe(200)
    expect(readSummary).toHaveBeenCalledWith({ tenantId: TENANT_A, organizationId: ORG_B1 })
  })

  it('does not echo the cached scope back to the caller', async () => {
    const body = (await (await GET(buildRequest())).json()) as Record<string, unknown>

    expect(body).not.toHaveProperty('tenantId')
    expect(body).not.toHaveProperty('organizationId')
  })

  it('returns 401 without a tenant instead of reading an unscoped summary', async () => {
    mockAuth.value = { sub: USER_A, orgId: ORG_A1, tenantId: null }

    const response = await GET(buildRequest())

    expect(response.status).toBe(401)
    expect(readSummary).not.toHaveBeenCalled()
  })

  it('returns 400 without an organization instead of reading a tenant-wide summary', async () => {
    mockAuth.value = { sub: USER_A, orgId: null, tenantId: TENANT_A }
    mockScope.value = { selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_A }
    mockAuthorizedOrgId.value = null

    const response = await GET(buildRequest())

    expect(response.status).toBe(400)
    expect(readSummary).not.toHaveBeenCalled()
  })

  it('fails closed with 422 and clears cookie when organization selection is rejected', async () => {
    mockScope.value = {
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_B1],
      tenantId: TENANT_A,
      selectionRejected: true,
    }

    const response = await GET(buildRequest())

    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    await expect(response.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(readSummary).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on explicitly empty organization scope', async () => {
    mockScope.value = { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_A }
    mockAuthorizedOrgId.value = null

    const response = await GET(buildRequest())

    expect(response.status).toBe(403)
    expect(readSummary).not.toHaveBeenCalled()
  })

  it('returns 500 rather than a partial body when the service fails', async () => {
    readSummary.mockRejectedValueOnce(new Error('[internal] boom'))

    const response = await GET(buildRequest())

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: 'Internal server error' })
  })
})
