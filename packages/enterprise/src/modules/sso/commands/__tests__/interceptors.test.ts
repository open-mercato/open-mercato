/** @jest-environment node */

import type { CommandInterceptorContext } from '@open-mercato/shared/lib/commands/command-interceptor'
import { runCommandInterceptorsBefore } from '@open-mercato/shared/lib/commands/command-interceptor-runner'
import { DOMAIN_OWNERSHIP_COMPAT_ENV } from '../../lib/domain-ownership'

const mockFindUser = jest.fn()
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindUser(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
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

import { interceptors } from '../interceptors'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const SIBLING_ORG_ID = '77777777-7777-4777-8777-777777777777'
const FOREIGN_TENANT_ID = '88888888-8888-4888-8888-888888888888'
const FOREIGN_ORG_ID = '99999999-9999-4999-8999-999999999999'
const USER_ID = 'a3b3c3d3-3333-4333-8333-33333333abcd'
const OTHER_USER_ID = '44444444-4444-4444-8444-444444444444'
const BLOCKED_MESSAGE = 'translated:sso.errors.profileEmailDomainManaged'

const guard = interceptors.find((entry) => entry.id === 'sso.block-self-email-change-into-sso-domain')!

type OrgRow = { id: string; tenant_id: string | null; deleted_at: Date | null }
type SsoConfigRow = {
  tenant_id: string | null
  organization_id: string
  allowed_domains: string[] | null
  is_active?: boolean
  deleted_at: Date | null
}

let orgRows: OrgRow[] = []
let configRows: SsoConfigRow[] = []
const kyselyTablesQueried: string[] = []

type Predicate = (row: Record<string, unknown>) => boolean

function evalComparison(column: string, op: string, value: unknown): Predicate {
  return (row) => {
    const actual = row[column] ?? null
    if (op === '=') return actual === value
    if (op === 'is') return actual === value
    if (op === 'in') return Array.isArray(value) && value.includes(actual)
    throw new Error(`Unsupported operator: ${op}`)
  }
}

function createFakeKysely() {
  const eb = Object.assign(
    (column: string, op: string, value: unknown) => evalComparison(column, op, value),
    {
      or: (predicates: Predicate[]): Predicate => (row) => predicates.some((predicate) => predicate(row)),
    },
  )

  return {
    selectFrom: (table: 'organizations' | 'sso_configs') => {
      kyselyTablesQueried.push(table)
      const predicates: Predicate[] = []
      const builder = {
        select: () => builder,
        where: (colOrFn: string | ((exprBuilder: typeof eb) => Predicate), op?: string, value?: unknown) => {
          if (typeof colOrFn === 'function') {
            predicates.push(colOrFn(eb))
          } else {
            predicates.push(evalComparison(colOrFn, op!, value))
          }
          return builder
        },
        execute: async () => {
          const source = (table === 'organizations' ? orgRows : configRows) as Record<string, unknown>[]
          return source.filter((row) => predicates.every((predicate) => predicate(row)))
        },
        executeTakeFirst: async () => {
          const source = (table === 'organizations' ? orgRows : configRows) as Record<string, unknown>[]
          return source.find((row) => predicates.every((predicate) => predicate(row)))
        },
      }
      return builder
    },
  }
}

const forkedEm = {
  marker: 'forked-em',
  getKysely: jest.fn(() => createFakeKysely()),
}
const em = { fork: jest.fn(() => forkedEm) }

function buildContext(auth: Record<string, unknown> | null = { sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID }): CommandInterceptorContext {
  return {
    commandId: 'auth.users.update',
    auth: auth as CommandInterceptorContext['auth'],
    selectedOrganizationId: ORG_ID,
    container: { resolve: jest.fn((name: string) => (name === 'em' ? em : undefined)) } as unknown as CommandInterceptorContext['container'],
  }
}

function ssoConfigRow(allowedDomains: string[], overrides: Partial<SsoConfigRow> = {}): SsoConfigRow {
  return {
    tenant_id: TENANT_ID,
    organization_id: ORG_ID,
    allowed_domains: allowedDomains,
    is_active: true,
    deleted_at: null,
    ...overrides,
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.replaceProperty(process, 'env', { ...process.env })
  delete process.env[DOMAIN_OWNERSHIP_COMPAT_ENV]
  kyselyTablesQueried.length = 0
  orgRows = [
    { id: ORG_ID, tenant_id: TENANT_ID, deleted_at: null },
    { id: SIBLING_ORG_ID, tenant_id: TENANT_ID, deleted_at: null },
    { id: FOREIGN_ORG_ID, tenant_id: FOREIGN_TENANT_ID, deleted_at: null },
  ]
  configRows = [ssoConfigRow(['corp.example'])]
  mockFindUser.mockResolvedValue({
    id: USER_ID,
    email: 'mallory@personal.example',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  })
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('sso.block-self-email-change-into-sso-domain', () => {
  it('targets the user update command before execution', () => {
    expect(guard.targetCommand).toBe('auth.users.update')
    expect(typeof guard.beforeExecute).toBe('function')
  })

  it('rejects a self email change into a domain listed by a sibling organization in the user’s tenant without decrypting SSO secrets', async () => {
    configRows = [ssoConfigRow(['corp.example'], { organization_id: SIBLING_ORG_ID })]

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
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
    expect(kyselyTablesQueried).toContain('sso_configs')
  })

  it('rejects a listed domain owned by a sibling organization whose SSO config has tenant_id = null (#13943)', async () => {
    configRows = [ssoConfigRow(['corp.example'], { tenant_id: null, organization_id: SIBLING_ORG_ID })]

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toMatchObject({ ok: false, status: 403 })
  })

  it('rejects a listed domain owned by the user’s organization when its config has no tenant', async () => {
    configRows = [ssoConfigRow(['corp.example'], { tenant_id: null, organization_id: ORG_ID })]

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toMatchObject({ ok: false, status: 403 })
  })

  it.each(['unverified', 'pending', 'released'])('rejects a listed domain with a %s proof (#13943)', async (state) => {
    const domain = `${state}.example`
    configRows = [ssoConfigRow(['verified.example', domain])]

    const result = await guard.beforeExecute!({ id: USER_ID, email: `ceo@${domain}` }, buildContext())

    expect(result).toEqual({
      ok: false,
      status: 403,
      message: BLOCKED_MESSAGE,
      body: { error: BLOCKED_MESSAGE, issues: [{ path: ['email'], message: BLOCKED_MESSAGE }] },
    })
  })

  it('rejects a listed domain on an inactive (non-deleted) SSO configuration (#13943)', async () => {
    configRows = [ssoConfigRow(['pending-setup.example'], { is_active: false })]

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'ceo@pending-setup.example' }, buildContext())

    expect(result).toMatchObject({ ok: false, status: 403 })
  })

  it('ignores soft-deleted SSO configurations', async () => {
    configRows = [ssoConfigRow(['deleted-config.example'], { deleted_at: new Date() })]

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'ceo@deleted-config.example' }, buildContext())

    expect(result).toBeUndefined()
  })

  it('allows a domain listed only on a foreign tenant or foreign organization', async () => {
    configRows = [
      ssoConfigRow(['foreign.example'], { tenant_id: FOREIGN_TENANT_ID, organization_id: FOREIGN_ORG_ID }),
      ssoConfigRow(['foreign-null-tenant.example'], { tenant_id: null, organization_id: FOREIGN_ORG_ID }),
    ]

    expect(await guard.beforeExecute!({ id: USER_ID, email: 'cfo@foreign.example' }, buildContext())).toBeUndefined()
    expect(await guard.beforeExecute!({ id: USER_ID, email: 'cfo@foreign-null-tenant.example' }, buildContext())).toBeUndefined()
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

  it.each([undefined, 'true'])('matches the email domain against allowed domains case-insensitively (compat=%s)', async (compat) => {
    if (compat) process.env[DOMAIN_OWNERSHIP_COMPAT_ENV] = compat
    configRows = [ssoConfigRow([' Corp.Example '])]

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'CFO@CORP.example' }, buildContext())

    expect(result).toMatchObject({ ok: false, status: 403 })
  })

  it('allows a change into a domain no SSO configuration in scope lists', async () => {
    const result = await guard.beforeExecute!({ id: USER_ID, email: 'mallory@elsewhere.example' }, buildContext())

    expect(result).toBeUndefined()
  })

  it('does not match a subdomain of a listed domain', async () => {
    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@eu.corp.example' }, buildContext())

    expect(result).toBeUndefined()
  })

  it('allows the change when the tenant has no SSO configurations', async () => {
    configRows = []

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toBeUndefined()
  })

  it('passes an unchanged email, ignoring letter case, without looking up SSO configurations', async () => {
    mockFindUser.mockResolvedValue({ id: USER_ID, email: 'cfo@corp.example', tenantId: TENANT_ID, organizationId: ORG_ID })

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'CFO@Corp.Example' }, buildContext())

    expect(result).toBeUndefined()
    expect(kyselyTablesQueried).toEqual([])
  })

  it('ignores malformed emails containing internal whitespace or multiple @ symbols', async () => {
    for (const invalidEmail of ['ceo@ corp.example', 'ceo @corp.example', 'ceo@a.example@corp.example']) {
      const result = await guard.beforeExecute!({ id: USER_ID, email: invalidEmail }, buildContext())
      expect(result).toBeUndefined()
    }
    expect(mockFindUser).not.toHaveBeenCalled()
  })

  it('passes an update without an email, such as a password-only change, without database access', async () => {
    const result = await guard.beforeExecute!({ id: USER_ID, password: 'Changed2@Secure' }, buildContext())

    expect(result).toBeUndefined()
    expect(mockFindUser).not.toHaveBeenCalled()
    expect(kyselyTablesQueried).toEqual([])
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
    expect(kyselyTablesQueried).toEqual([])
  })

  it('resolves the tenant from the user’s organization when user.tenantId is null and blocks sibling-org domains', async () => {
    const actorTenantId = '55555555-5555-4555-8555-555555555555'
    const actorOrgId = '66666666-6666-4666-8666-666666666666'
    mockFindUser.mockResolvedValue({ id: USER_ID, email: 'mallory@personal.example', tenantId: null, organizationId: ORG_ID })
    configRows = [ssoConfigRow(['corp.example'], { tenant_id: null, organization_id: SIBLING_ORG_ID })]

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
  })

  it('skips the configuration lookup for a user with neither tenant nor organization', async () => {
    mockFindUser.mockResolvedValue({ id: USER_ID, email: 'root@personal.example', tenantId: null, organizationId: null })

    const result = await guard.beforeExecute!({ id: USER_ID, email: 'cfo@corp.example' }, buildContext())

    expect(result).toBeUndefined()
    expect(kyselyTablesQueried).toEqual([])
  })
})
