/** @jest-environment node */
jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({
  isTenantDataEncryptionEnabled: () => false,
  isEncryptionDebugEnabled: () => false,
}))

import {
  deactivateDemoUsersIfSelfOnboardingEnabled,
  resolveDemoUserEmails,
} from '@open-mercato/core/modules/auth/lib/setup-app'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const mockLogger = jest.requireMock('@open-mercato/shared/lib/logger').createLogger('test') as {
  debug: jest.Mock
  info: jest.Mock
  warn: jest.Mock
  error: jest.Mock
}


jest.setTimeout(30_000)

type DemoUserRow = {
  id?: string
  email: string
  passwordHash: string | null
  isConfirmed: boolean
}

const ENV_KEYS = [
  'NODE_ENV',
  'SELF_SERVICE_ONBOARDING_ENABLED',
  'OM_INIT_FLOW',
  'OM_INIT_SUPERADMIN_EMAIL',
  'OM_INIT_DEV_FALLBACK_EMAIL',
  'DEMO_MODE',
  'OM_INIT_ADMIN_EMAIL',
  'OM_INIT_EMPLOYEE_EMAIL',
]

const setupScope = { tenantId: 'setup-tenant', organizationId: 'setup-org' }
const demoUserIds = ['superadmin@acme.com', 'admin@acme.com', 'employee@acme.com']

function buildEm(initialRows: DemoUserRow[], throwForIds = new Set<string>()) {
  const rows = initialRows.map((row) => ({ ...row, id: row.id ?? row.email }))
  const queriedIds: string[] = []
  const findOne = jest.fn(async (Entity: typeof User, { id }: { id: string }) => {
    if (Entity !== User) return null
    queriedIds.push(id)
    if (throwForIds.has(id)) throw new Error(`SIMULATED_DECRYPTION_FAILURE for ${id}`)
    return rows.find((row) => row.id === id) ?? null
  })
  const flush = jest.fn(async () => undefined)
  const persist = jest.fn(() => ({ flush }))
  const em = { findOne, persist, flush } as unknown as EntityManager
  return { em, rows, queriedIds, findOne, flush }
}

describe('deactivateDemoUsersIfSelfOnboardingEnabled', () => {
  const savedEnv: Record<string, string | undefined> = {}
  let consoleErrorSpy: jest.Mock

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
    mockLogger.error.mockClear()
    consoleErrorSpy = mockLogger.error
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
    consoleErrorSpy.mockRestore()
  })

  it.each(['true', '1', 'yes', 'y', 'on', 'enable', 'enabled', '  TrUe  '])(
    'A — neutralizes all three demo users when SELF_SERVICE_ONBOARDING_ENABLED is %j',
    async (flag) => {
      process.env.SELF_SERVICE_ONBOARDING_ENABLED = flag
      const { em, rows, flush } = buildEm([
        { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
        { email: 'admin@acme.com', passwordHash: 'hash-admin', isConfirmed: true },
        { email: 'employee@acme.com', passwordHash: 'hash-emp', isConfirmed: true },
      ])

      await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

      for (const row of rows) {
        expect(row.passwordHash).toBeNull()
        expect(row.isConfirmed).toBe(false)
      }
      expect(flush).toHaveBeenCalledTimes(3)
    },
  )

  it('deactivates the provisioned IDs across configured demo addresses', async () => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
    process.env.OM_INIT_ADMIN_EMAIL = 'override-admin@example.com'
    process.env.OM_INIT_EMPLOYEE_EMAIL = 'override-employee@example.com'

    const { em, rows, queriedIds, flush } = buildEm([
      { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
      { email: 'override-admin@example.com', passwordHash: 'hash-admin', isConfirmed: true },
      { email: 'override-employee@example.com', passwordHash: 'hash-emp', isConfirmed: true },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, rows.map(({ id }) => id))

    expect(queriedIds).toEqual(
      expect.arrayContaining([
        'superadmin@acme.com',
        'override-admin@example.com',
        'override-employee@example.com',
      ]),
    )
    expect(queriedIds).not.toContain('admin@acme.com')
    expect(queriedIds).not.toContain('employee@acme.com')
    for (const row of rows) {
      expect(row.passwordHash).toBeNull()
      expect(row.isConfirmed).toBe(false)
    }
    expect(flush).toHaveBeenCalledTimes(3)
  })

  it('C — is a no-op when SELF_SERVICE_ONBOARDING_ENABLED is unset', async () => {
    delete process.env.SELF_SERVICE_ONBOARDING_ENABLED
    const { em, findOne, flush } = buildEm([
      { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

    expect(findOne).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it.each(['false', '0', 'off', '', 'unexpected', undefined])(
    'C — is a no-op when SELF_SERVICE_ONBOARDING_ENABLED is %j',
    async (flag) => {
      if (flag === undefined) delete process.env.SELF_SERVICE_ONBOARDING_ENABLED
      else process.env.SELF_SERVICE_ONBOARDING_ENABLED = flag
      const { em, findOne, flush } = buildEm([
        { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
      ])

      await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

      expect(findOne).not.toHaveBeenCalled()
      expect(flush).not.toHaveBeenCalled()
    },
  )

  it.each(['OM_INIT_SUPERADMIN_EMAIL', 'OM_INIT_DEV_FALLBACK_EMAIL'])('keeps demo users in demo mode when %s is configured', async (ownerEmailKey) => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = '1'
    process.env.OM_INIT_FLOW = 'true'
    process.env[ownerEmailKey] = 'customized-super@example.com'
    // DEMO_MODE unset → isDemoModeEnabled() returns true by default

    const { em, findOne, flush } = buildEm([
      { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
      { email: 'admin@acme.com', passwordHash: 'hash-admin', isConfirmed: true },
      { email: 'employee@acme.com', passwordHash: 'hash-emp', isConfirmed: true },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

    expect(findOne).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })

  it('ignores OM_INIT_DEV_FALLBACK_EMAIL for the init-flow exemption in production', async () => {
    process.env.NODE_ENV = 'production'
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = '1'
    process.env.OM_INIT_FLOW = 'true'
    process.env.OM_INIT_DEV_FALLBACK_EMAIL = 'customized-super@example.com'

    const { em, rows, flush } = buildEm([
      { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
      { email: 'admin@acme.com', passwordHash: 'hash-admin', isConfirmed: true },
      { email: 'employee@acme.com', passwordHash: 'hash-emp', isConfirmed: true },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

    for (const row of rows) {
      expect(row.passwordHash).toBeNull()
      expect(row.isConfirmed).toBe(false)
    }
    expect(flush).toHaveBeenCalledTimes(3)
  })

  it('E — per-user error isolation: superadmin lookup throws but admin + employee still get neutralized', async () => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'

    const { em, rows, flush } = buildEm(
      [
        { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
        { email: 'admin@acme.com', passwordHash: 'hash-admin', isConfirmed: true },
        { email: 'employee@acme.com', passwordHash: 'hash-emp', isConfirmed: true },
      ],
      new Set(['superadmin@acme.com']),
    )

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

    const superadminRow = rows.find((row) => row.email === 'superadmin@acme.com')!
    const adminRow = rows.find((row) => row.email === 'admin@acme.com')!
    const employeeRow = rows.find((row) => row.email === 'employee@acme.com')!

    // Superadmin lookup threw before we touched the row.
    expect(superadminRow.passwordHash).toBe('hash-super')
    expect(superadminRow.isConfirmed).toBe(true)

    // Admin + employee still neutralized.
    expect(adminRow.passwordHash).toBeNull()
    expect(adminRow.isConfirmed).toBe(false)
    expect(employeeRow.passwordHash).toBeNull()
    expect(employeeRow.isConfirmed).toBe(false)
    expect(flush).toHaveBeenCalledTimes(2)

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1)
    const [message, fields] = consoleErrorSpy.mock.calls[0]
    expect(String(message)).toContain('Failed to deactivate demo user')
    expect(fields).toMatchObject({ ...setupScope, userId: 'superadmin@acme.com' })
  })

  it('skips missing rows (returns null) without touching anything else', async () => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'

    const { em, rows, flush } = buildEm([
      // Only admin exists; superadmin and employee never seeded.
      { email: 'admin@acme.com', passwordHash: 'hash-admin', isConfirmed: true },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

    const adminRow = rows.find((row) => row.email === 'admin@acme.com')!
    expect(adminRow.passwordHash).toBeNull()
    expect(adminRow.isConfirmed).toBe(false)
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('is idempotent: already-neutralized users do not re-flush', async () => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'

    const { em, flush } = buildEm([
      { email: 'superadmin@acme.com', passwordHash: null, isConfirmed: false },
      { email: 'admin@acme.com', passwordHash: null, isConfirmed: false },
      { email: 'employee@acme.com', passwordHash: null, isConfirmed: false },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, demoUserIds)

    // Nothing was dirty → no flush at all.
    expect(flush).not.toHaveBeenCalled()
  })

  it('uses the provisioned ID even when stored emails match', async () => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
    const { em, rows, flush, findOne } = buildEm([
      { id: 'existing-owner', email: 'sealed-email', passwordHash: 'hash-operator', isConfirmed: true },
      { id: 'demo-user', email: 'sealed-email', passwordHash: 'hash-admin', isConfirmed: true },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em, setupScope, ['demo-user'])

    expect(findOne).toHaveBeenCalledWith(User, { ...setupScope, id: 'demo-user', deletedAt: null }, {})
    expect(rows[0]).toMatchObject({ passwordHash: 'hash-operator', isConfirmed: true })
    expect(rows[1]).toMatchObject({ passwordHash: null, isConfirmed: false })
    expect(flush).toHaveBeenCalledTimes(1)
  })

  it('safely no-ops when called without scope or provisioned demo IDs', async () => {
    process.env.SELF_SERVICE_ONBOARDING_ENABLED = 'true'
    const { em, findOne, flush } = buildEm([
      { email: 'superadmin@acme.com', passwordHash: 'hash-super', isConfirmed: true },
    ])

    await deactivateDemoUsersIfSelfOnboardingEnabled(em)

    expect(findOne).not.toHaveBeenCalled()
    expect(flush).not.toHaveBeenCalled()
  })
})

describe('resolveDemoUserEmails', () => {
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
  })

  it('returns acme.com defaults when no env overrides are set', () => {
    const result = resolveDemoUserEmails()
    expect(result).toEqual([
      { role: 'superadmin', email: 'superadmin@acme.com' },
      { role: 'admin', email: 'admin@acme.com' },
      { role: 'employee', email: 'employee@acme.com' },
    ])
  })

  it('applies OM_INIT_ADMIN_EMAIL / OM_INIT_EMPLOYEE_EMAIL overrides without affecting the superadmin entry', () => {
    process.env.OM_INIT_ADMIN_EMAIL = 'custom-admin@x.test'
    process.env.OM_INIT_EMPLOYEE_EMAIL = 'custom-employee@x.test'
    const result = resolveDemoUserEmails()
    expect(result).toEqual([
      { role: 'superadmin', email: 'superadmin@acme.com' },
      { role: 'admin', email: 'custom-admin@x.test' },
      { role: 'employee', email: 'custom-employee@x.test' },
    ])
  })

  it('treats whitespace-only env values as unset (matches readEnvValue trim semantics)', () => {
    process.env.OM_INIT_ADMIN_EMAIL = '   '
    process.env.OM_INIT_EMPLOYEE_EMAIL = '\t\n'
    const result = resolveDemoUserEmails()
    expect(result.find((row) => row.role === 'admin')?.email).toBe('admin@acme.com')
    expect(result.find((row) => row.role === 'employee')?.email).toBe('employee@acme.com')
  })
})
