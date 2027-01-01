import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import { UserRole } from '@open-mercato/core/modules/auth/data/entities'
import type {
  SsoRoleAssignmentSyncHook,
  SsoRoleAssignmentSyncInput,
} from '../../sso/lib/role-assignment-sync-hook'
import { AccessScopeGrant } from '../data/entities'

export type AccessScopeCacheInvalidator = (input: { userId: string; tenantId: string }) => Promise<void>

export type SsoGrantSyncResult = { pruned: number }

export function buildSsoGrantPruneFilter(
  tenantId: string,
  userId: string,
  roleIds: readonly string[],
): FilterQuery<AccessScopeGrant> {
  return {
    tenantId,
    source: 'sso',
    subjectKind: 'role_assignment',
    subjectId: userId,
    roleId: { $in: [...roleIds] },
    deletedAt: null,
  }
}

function readRelationId(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const id = (value as { id?: unknown }).id
    return typeof id === 'string' ? id : null
  }
  return null
}

async function loadHeldRoleIds(em: EntityManager, tenantId: string, userId: string, roleIds: readonly string[]): Promise<Set<string>> {
  const links = await em.find(
    UserRole,
    { user: userId, role: { $in: [...roleIds], tenantId, deletedAt: null }, deletedAt: null } as FilterQuery<UserRole>,
    { fields: ['id', 'role'] },
  )
  return new Set(links.map((link) => readRelationId(link.role)).filter((roleId): roleId is string => !!roleId))
}

export class AccessScopeGrantSync implements SsoRoleAssignmentSyncHook {
  constructor(
    private readonly em: EntityManager,
    private readonly invalidateCache?: AccessScopeCacheInvalidator,
  ) {}

  async syncSsoGrants(input: SsoRoleAssignmentSyncInput): Promise<SsoGrantSyncResult> {
    const removedRoleIds = Array.from(new Set(input.removedRoleIds.filter((id) => typeof id === 'string' && id.length > 0)))
    if (!input.tenantId || !input.userId || removedRoleIds.length === 0) return { pruned: 0 }
    const em = input.em ?? this.em
    const held = await loadHeldRoleIds(em, input.tenantId, input.userId, removedRoleIds)
    const releasedRoleIds = removedRoleIds.filter((roleId) => !held.has(roleId))
    if (releasedRoleIds.length === 0) return { pruned: 0 }
    const now = new Date()
    const pruned = await em.nativeUpdate(
      AccessScopeGrant,
      buildSsoGrantPruneFilter(input.tenantId, input.userId, releasedRoleIds),
      { deletedAt: now, updatedAt: now },
    )
    if (pruned > 0 && this.invalidateCache) {
      const invalidate = () => this.invalidateCache!({ userId: input.userId, tenantId: input.tenantId })
      if (input.onCommit) {
        input.onCommit(invalidate)
      } else {
        await invalidate()
      }
    }
    return { pruned }
  }
}
