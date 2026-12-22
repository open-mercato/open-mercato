import { Session } from '@open-mercato/core/modules/auth/data/entities'
import { resolveCanonicalStaffAuthContext } from '@open-mercato/core/modules/auth/lib/sessionIntegrity'
import { AuthService } from '@open-mercato/core/modules/auth/services/authService'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { areSealedReadsKept, isUnavailableKeyLookupKept } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { CustomerUserService } from '@open-mercato/core/modules/customer_accounts/services/customerUserService'
import { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'

type ScopeSeen = { kept: boolean; driverOutage: boolean }

const seen: ScopeSeen[] = []

function recordScope(): void {
  seen.push({ kept: areSealedReadsKept(), driverOutage: isUnavailableKeyLookupKept(new EncryptionUnavailableError()) })
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: async () => {
    recordScope()
    return null
  },
  findWithDecryption: async () => {
    recordScope()
    return []
  },
}))

const userId = '11111111-1111-4111-8111-111111111111'
const sessionId = '88888888-8888-4888-8888-888888888888'

describe('staff identity reads during a key outage (F1, F2)', () => {
  beforeEach(() => {
    seen.length = 0
  })

  it('runs the session check with sealed reads kept, also for a selected-driver outage', async () => {
    await resolveCanonicalStaffAuthContext({} as never, { sub: userId, sid: sessionId, roles: [] })

    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((scope) => scope.kept && scope.driverOutage)).toBe(true)
    expect(areSealedReadsKept()).toBe(false)
  })

  it('runs the staff e-mail and role lookups with sealed reads kept but lets a selected-driver failure through (D43)', async () => {
    const service = new AuthService({} as never)

    await service.findUserByEmail('someone@example.test')
    await service.findUsersByEmail('someone@example.test')
    await service.findUserByEmailAndTenant('someone@example.test', '22222222-2222-4222-8222-222222222222')
    await service.getUserRoles({ id: userId, tenantId: '22222222-2222-4222-8222-222222222222', organizationId: null } as never)

    expect(seen).toEqual([
      { kept: true, driverOutage: false },
      { kept: true, driverOutage: false },
      { kept: true, driverOutage: false },
      { kept: true, driverOutage: false },
    ])
  })

  it('runs the session refresh with sealed reads kept, also for a selected-driver outage', async () => {
    const em = { findOne: jest.fn(async (entity: unknown) => (entity === Session
      ? { id: sessionId, user: { id: userId }, deletedAt: null, expiresAt: new Date(Date.now() + 60_000) }
      : null)) }
    const service = new AuthService(em as never)

    await expect(service.refreshFromSessionToken('session-token')).resolves.toBeNull()

    expect(seen).toEqual([{ kept: true, driverOutage: true }])
    expect(em.findOne).toHaveBeenCalledWith(Session, expect.any(Object))
  })

  it('runs the portal e-mail lookup with sealed reads kept but lets a selected-driver failure through', async () => {
    const service = new CustomerUserService({} as never)

    await service.findByEmail('customer@example.test', '22222222-2222-4222-8222-222222222222')

    expect(seen).toEqual([{ kept: true, driverOutage: false }])
  })

  it('runs the access-control lookups with sealed reads kept, also for a selected-driver outage', async () => {
    const recordingEm = {
      findOne: jest.fn(async () => {
        recordScope()
        return null
      }),
      find: jest.fn(async () => {
        recordScope()
        return []
      }),
    }
    const em = { ...recordingEm, fork: () => recordingEm }
    const rbac = new RbacService(em as never)
    const scope = { tenantId: '22222222-2222-4222-8222-222222222222', organizationId: null }

    await rbac.loadAcl(userId, scope)
    await rbac.loadAclWithEntityManager(em as never, userId, scope)
    await rbac.userHasAllFeatures(userId, ['customers.people.view'], scope)

    expect(seen.length).toBeGreaterThanOrEqual(3)
    expect(seen.every((entry) => entry.kept && entry.driverOutage)).toBe(true)
    expect(areSealedReadsKept()).toBe(false)
  })
})
