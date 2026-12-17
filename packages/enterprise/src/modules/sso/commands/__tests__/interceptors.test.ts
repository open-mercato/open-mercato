/** @jest-environment node */

import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { runCommandInterceptorsBefore } from '@open-mercato/shared/lib/commands/command-interceptor-runner'
import { DOMAIN_OWNERSHIP_COMPAT_ENV } from '../../lib/domain-ownership'

const mockFindUser = jest.fn()
const mockFindConfigs = jest.fn()
const mockFindEligibleConfigForDomain = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindUser(...args),
  findWithDecryption: (...args: unknown[]) => mockFindConfigs(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (key: string) => `translated:${key}`,
  })),
}))

jest.mock('@open-mercato/core/modules/auth/data/entities', () => ({
  User: class User {},
}))

jest.mock('../../data/entities', () => ({
  SsoConfig: class SsoConfig {},
}))

jest.mock('../../lib/domain-proofs', () => ({
  findEligibleConfigForDomain: (...args: unknown[]) => mockFindEligibleConfigForDomain(...args),
}))

import { interceptors } from '../interceptors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = 'a3b3c3d3-3333-4333-8333-33333333abcd'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
const BLOCKED_MESSAGE = 'translated:sso.errors.profileEmailDomainManaged'

const guard = interceptors.find((entry) => entry.id === 'sso.block-self-email-change-into-sso-domain')!

const forkedEm = { marker: 'forked-em' }
const em = { fork: jest.fn(() => forkedEm) }

function buildContext(auth: Record<string, unknown> | null = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }): CommandInterceptorContext {
  return {
    commandId: 'auth.users.update',
    auth: auth as CommandInterceptorContext['auth'],
    selectedOrganizationId: ORG_ID,
    container: { resolve: jest.fn((name: string) => (name === 'em' ? em : undefined)) } as unknown as CommandInterceptorContext['container'],
  }
}

function activeConfig(allowedDomains: string[]) {
  return { id: 'config-1', tenantId: TENANT_ID, organizationId: ORG_ID, isActive: true, allowedDomains }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.replaceProperty(process, 'env', { ...process.env })
  delete process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]
  mockFindUser.mockResolvedValue({
    id: USER_ID,
    email: 'mallory@personal.example',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  })
  mockFindConfigs.mockResolvedValue([activeConfig(['corp.example'])])
  mockFindEligibleConfigForDomain.mockResolvedValue(activeConfig(['corp.example']))
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('sso.block-self-email-change-into-sso-domain', () => {
  it('targets the user update command before execution', () => {
    expect(guard.targetCommand).toBe('auth.users.update')
    expect(typeof guard.beforeExecute).toBe('function')
  })

  it('rejects a self email change into a domain verified by a sibling organization in the user’s tenant', async () => {
    mockFindEligibleConfigForDomain.mockResolvedValue({ ...activeConfig(['corp.example']), organizationId: 'sibling-org' })

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@CORP.example' }, buildContext())

    expect(result).toEqual({
      ok: false,
      status: 403,
      message: BLOCKED_MESSAGE,
      body: { error: BLOCKED_MESSAGE, issues: [{ path: ['email'], message: BLOCKED_MESSAGE }] },
    })
    expect(mockFindUser).toHaveBeenCalledWith(
      forkedEm,
      expect.anything(),
      { id: USER_ID, deletedAt: null },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(mockFindEligibleConfigForDomain).toHaveBeenCalledWith(forkedEm, { domain: 'corp.example' })
    expect(mockFindConfigs).not.toHaveBeenCalled()
  })

  it('rejects a verified domain owned by the user’s organization when its config has no tenant', async () => {
    mockFindEligibleConfigForDomain.mockResolvedValue({ ...activeConfig(['corp.example']), tenantId: null })

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toMatchObject({ ok: false, status: 403 })
    expect(mockFindEligibleConfigForDomain).toHaveBeenCalledWith(forkedEm, { domain: 'corp.example' })
  })

  it.each(['pending', 'released'])('allows a listed domain with a %s proof', async (state) => {
    const domain = `${state}.example`
    mockFindConfigs.mockResolvedValue([activeConfig([domain])])
    mockFindEligibleConfigForDomain.mockResolvedValue(null)

    const result = await guard.beforeExecute!({ id: USER_ID, email: `user@${domain}` }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindEligibleConfigForDomain).toHaveBeenCalledWith(forkedEm, { domain })
    expect(mockFindConfigs).not.toHaveBeenCalled()
  })

  it.each([
    [TENANT_ID, 'foreign-tenant'],
    [null, null],
  ])('allows a foreign organization’s domain for user tenant %s and config tenant %s', async (userTenantId, configTenantId) => {
    mockFindUser.mockResolvedValue({
      id: USER_ID,
      email: 'mallory@personal.example',
      tenantId: userTenantId,
      organizationId: ORG_ID,
    })
    mockFindEligibleConfigForDomain.mockResolvedValue({
      ...activeConfig(['corp.example']),
      tenantId: configTenantId,
      organizationId: 'foreign-org',
    })

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toBeUndefined()
  })

  it('surfaces the rejection as a 403 through the command interceptor runner', async () => {
    const outcome = await runCommandInterceptorsBefore(
      interceptors,
      'auth.users.update',
      { id: USER_ID, email: 'cfo@corp.example', password: undefined },
      buildContext(),
      [],
    )

    expect(outcome.ok).toBe(false)
    expect(outcome.error).toMatchObject({ status: 403, body: { error: BLOCKED_MESSAGE } })
  })

  it('matches the email domain against allowed domains case-insensitively in compatibility mode', async () => {
    process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = 'true'
    mockFindConfigs.mockResolvedValue([activeConfig([' Corp.Example '])])

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'CFO@CORP.example' }, buildContext())

    expect(result).toMatchObject({ ok: false, status: 403 })
    expect(mockFindEligibleConfigForDomain).not.toHaveBeenCalled()
    expect(mockFindConfigs).toHaveBeenCalledWith(
      forkedEm,
      expect.anything(),
      {
        isActive: true,
        deletedAt: null,
        $or: [{ tenantId: TENANT_ID }, { organizationId: ORG_ID }],
      },
      undefined,
      { tenantId: TENANT_ID, organizationId: null },
    )
  })

  it('allows a change into a domain no active SSO configuration lists in compatibility mode', async () => {
    process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = 'true'
    const result = await guard.beforeExecute!({ id: USER_ID, email: 'mallory@elsewhere.example' }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindConfigs).toHaveBeenCalledTimes(1)
  })

  it('does not match a subdomain of an allowed domain in compatibility mode', async () => {
    process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = 'true'
    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@eu.corp.example' }, buildContext())

    expect(result).toBeUndefined()
  })

  it('allows the change when the tenant has no active SSO configuration in compatibility mode', async () => {
    process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = 'true'
    mockFindConfigs.mockResolvedValue([])

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toBeUndefined()
  })

  it('passes an unchanged email, ignoring letter case, without looking up SSO configurations', async () => {
    mockFindUser.mockResolvedValue({ id: USER_ID, email: 'cfo@corp.example', tenantId: TENANT_ID, organizationId: ORG_ID })

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'CFO@Corp.Example' }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindConfigs).not.toHaveBeenCalled()
    expect(mockFindEligibleConfigForDomain).not.toHaveBeenCalled()
  })

  it('passes an update without an email, such as a password-only change, without database access', async () => {
    const result = await guard.beforeExecute!({ id: USER_ID, password: 'Changed2@Secure' }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindUser).not.toHaveBeenCalled()
    expect(mockFindConfigs).not.toHaveBeenCalled()
    expect(mockFindEligibleConfigForDomain).not.toHaveBeenCalled()
  })

  it('treats the caller’s own id written in another letter case as a self change', async () => {
    const result = await guard.beforeExecute!({ id: USER_ID.toUpperCase(), email: 'cfo@corp.example' }, buildContext())

    expect(result).toMatchObject({ ok: false, status: 403 })
    expect(mockFindUser).toHaveBeenCalledWith(
      forkedEm,
      expect.anything(),
      { id: USER_ID, deletedAt: null },
      undefined,
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
  })

  it('leaves edits of another user to the admin user-management rules', async () => {
    const result = await guard.beforeExecute!({ id: OTHER_USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindUser).not.toHaveBeenCalled()
  })

  it('ignores API-key principals and unauthenticated contexts', async () => {
    const apiKey = await guard.beforeExecute!(
      { id: USER_ID, email: 'cfo@corp.example' },
      buildContext({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true }),
    )
    const anonymous = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext(null))

    expect(apiKey).toBeUndefined()
    expect(anonymous).toBeUndefined()
    expect(mockFindUser).not.toHaveBeenCalled()
  })

  it('leaves a missing user to the update command', async () => {
    mockFindUser.mockResolvedValue(null)

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindConfigs).not.toHaveBeenCalled()
    expect(mockFindEligibleConfigForDomain).not.toHaveBeenCalled()
  })

  it('reads the user in the actor scope and checks the user’s own organization when the tenant is unknown', async () => {
    process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = 'true'
    const actorTenantId = '55555555-5555-4555-8555-555555555555'
    const actorOrgId = '66666666-6666-4666-8666-666666666666'
    mockFindUser.mockResolvedValue({ id: USER_ID, email: 'mallory@personal.example', tenantId: null, organizationId: ORG_ID })

    const result = await guard.beforeExecute!(
      { id: USER_ID, email: 'cfo@corp.example' },
      buildContext({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, actorTenantId, actorOrgId }),
    )

    expect(result).toMatchObject({ ok: false, status: 403 })
    expect(mockFindUser).toHaveBeenCalledWith(
      forkedEm,
      expect.anything(),
      { id: USER_ID, deletedAt: null },
      undefined,
      { tenantId: actorTenantId, organizationId: actorOrgId },
    )
    expect(mockFindConfigs).toHaveBeenCalledWith(
      forkedEm,
      expect.anything(),
      { isActive: true, deletedAt: null, $or: [{ organizationId: ORG_ID }] },
      undefined,
      { tenantId: null, organizationId: null },
    )
  })

  it('skips the configuration lookup for a user with neither tenant nor organization', async () => {
    mockFindUser.mockResolvedValue({ id: USER_ID, email: 'root@personal.example', tenantId: null, organizationId: null })

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindConfigs).not.toHaveBeenCalled()
    expect(mockFindEligibleConfigForDomain).not.toHaveBeenCalled()
  })
})
