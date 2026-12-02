import type { McpToolContext } from '@open-mercato/ai-assistant/modules/ai_assistant/lib/types'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveVerifiedSessionKeyUserId } from '@open-mercato/core/modules/api_keys/services/sessionKeyRoles'
import { authorizeDatabaseUsagePrincipal } from '../authorization'
import { authorizeDatabaseUsageToolContext, resolveToolContextApiKeyId } from '../toolAuthorization'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/core/modules/api_keys/services/sessionKeyRoles', () => ({
  isSessionBoundApiKey: (key: { sessionUserId?: string | null }) => Boolean(key.sessionUserId),
  resolveVerifiedSessionKeyUserId: jest.fn(),
}))

jest.mock('../authorization', () => {
  const actual = jest.requireActual('../authorization')
  return { ...actual, authorizeDatabaseUsagePrincipal: jest.fn(async () => ({ ok: false, status: 403, reason: 'forbidden' })) }
})

const mockedFind = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockedSessionUser = resolveVerifiedSessionKeyUserId as jest.MockedFunction<typeof resolveVerifiedSessionKeyUserId>
const mockedPrincipal = authorizeDatabaseUsagePrincipal as jest.MockedFunction<typeof authorizeDatabaseUsagePrincipal>

const KEY_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '44444444-4444-4444-8444-444444444444'

function buildContext(overrides: Partial<McpToolContext>): McpToolContext {
  return {
    tenantId: TENANT_ID,
    organizationId: null,
    userId: null,
    container: { resolve: jest.fn(() => ({})) },
    userFeatures: [],
    isSuperAdmin: false,
    ...overrides,
  } as unknown as McpToolContext
}

describe('authorizeDatabaseUsageToolContext', () => {
  beforeEach(() => jest.clearAllMocks())

  it('resolves the key id from principal, requester and subject fields', () => {
    expect(resolveToolContextApiKeyId(buildContext({ principalApiKeyId: KEY_ID }))).toBe(KEY_ID)
    expect(resolveToolContextApiKeyId(buildContext({ apiKeyId: KEY_ID }))).toBe(KEY_ID)
    expect(resolveToolContextApiKeyId(buildContext({ userId: `api_key:${KEY_ID}` }))).toBe(KEY_ID)
    expect(resolveToolContextApiKeyId(buildContext({ userId: USER_ID }))).toBeNull()
  })

  it('authorizes a regular key as its creator with the key organization scope', async () => {
    mockedFind.mockResolvedValue({ id: KEY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, createdBy: USER_ID } as never)
    await authorizeDatabaseUsageToolContext(buildContext({ apiKeyId: KEY_ID }), ['database_usage.view'])
    expect(mockedPrincipal).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ sub: `api_key:${KEY_ID}`, isApiKey: true, keyId: KEY_ID, userId: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }),
      requiredFeatures: ['database_usage.view'],
    }))
  })

  it('authorizes a session-bound key as its verified session user', async () => {
    mockedFind.mockResolvedValue({ id: KEY_ID, tenantId: TENANT_ID, organizationId: ORG_ID, sessionUserId: USER_ID, createdBy: null } as never)
    mockedSessionUser.mockResolvedValue(USER_ID)
    await authorizeDatabaseUsageToolContext(buildContext({ principalApiKeyId: KEY_ID }))
    expect(mockedPrincipal).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ keyId: KEY_ID, userId: USER_ID, orgId: null }),
    }))
  })

  it('denies missing, expired or unbound keys without calling the principal check', async () => {
    mockedFind.mockResolvedValueOnce(null)
    expect(await authorizeDatabaseUsageToolContext(buildContext({ apiKeyId: KEY_ID }))).toEqual({ ok: false, status: 403, reason: 'forbidden' })
    mockedFind.mockResolvedValueOnce({ id: KEY_ID, tenantId: TENANT_ID, createdBy: USER_ID, expiresAt: new Date(Date.now() - 1000) } as never)
    expect(await authorizeDatabaseUsageToolContext(buildContext({ apiKeyId: KEY_ID }))).toEqual({ ok: false, status: 403, reason: 'forbidden' })
    mockedFind.mockResolvedValueOnce({ id: KEY_ID, tenantId: TENANT_ID, createdBy: null } as never)
    expect(await authorizeDatabaseUsageToolContext(buildContext({ apiKeyId: KEY_ID }))).toEqual({ ok: false, status: 403, reason: 'forbidden' })
    mockedFind.mockRejectedValueOnce(new Error('db down'))
    expect(await authorizeDatabaseUsageToolContext(buildContext({ apiKeyId: KEY_ID }))).toEqual({ ok: false, status: 403, reason: 'forbidden' })
    expect(mockedPrincipal).not.toHaveBeenCalled()
  })

  it('treats a plain user context as interactive and requires automation', async () => {
    await authorizeDatabaseUsageToolContext(buildContext({ userId: USER_ID, organizationId: ORG_ID }))
    expect(mockedPrincipal).toHaveBeenCalledWith(expect.objectContaining({
      auth: { sub: USER_ID, tenantId: TENANT_ID, actorTenantId: TENANT_ID, orgId: null },
      requireAutomation: true,
    }))
  })

  it('passes a null principal when the context has no user or key', async () => {
    await authorizeDatabaseUsageToolContext(buildContext({ userId: null }))
    expect(mockedPrincipal).toHaveBeenCalledWith(expect.objectContaining({ auth: null }))
  })
})
