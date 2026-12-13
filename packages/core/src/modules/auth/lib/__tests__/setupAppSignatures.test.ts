/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import type { Role } from '@open-mercato/core/modules/auth/data/entities'
import {
  ensureCustomRoleAcls,
  ensureDefaultRoleAcls,
  ensureRoleAclFor,
} from '@open-mercato/core/modules/auth/lib/setup-app'

type VoidRunner = () => Promise<void>

describe('setup-app public role ACL helpers', () => {
  it('keep their Promise<void> signatures for published callers', () => {
    const bind = (em: EntityManager, role: Role, tenantId: string): VoidRunner[] => [
      () => ensureDefaultRoleAcls(em, tenantId, []),
      () => ensureCustomRoleAcls(em, tenantId, []),
      () => ensureRoleAclFor(em, role, tenantId, []),
    ]
    expect(typeof bind).toBe('function')
  })
})
