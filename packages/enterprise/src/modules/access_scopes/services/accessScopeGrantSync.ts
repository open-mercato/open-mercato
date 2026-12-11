import type { EntityManager, FilterQuery } from '@mikro-orm/postgresql'
import type {
  SsoRoleAssignmentSyncHook,
  SsoRoleAssignmentSyncInput,
} from '../../sso/lib/role-assignment-sync-hook'
import { AccessScopeGrant } from '../data/entities'

export type AccessScopeCacheInvalidator = (input: { userId: string; tenantId: string }) => Promise<void>

export type SsoGrantSyncResult = { pruned: number }

export function buildSsoGrantPruneFilter(
  tenantId: string,
  assignmentIds: readonly string[],
): FilterQuery<AccessScopeGrant> {
  return {
    tenantId,
    source: 'sso',
    subjectKind: 'role_assignment',
    subjectId: { $in: [...assignmentIds] },
    deletedAt: null,
  }
}

export class AccessScopeGrantSync implements SsoRoleAssignmentSyncHook {
  constructor(
    private readonly em: EntityManager,
    private readonly invalidateCache?: AccessScopeCacheInvalidator,
  ) {}

  async syncSsoGrants(input: SsoRoleAssignmentSyncInput): Promise<SsoGrantSyncResult> {
    const assignmentIds = Array.from(new Set(input.removedAssignmentIds.filter((id) => typeof id === 'string' && id.length > 0)))
    if (!input.tenantId || assignmentIds.length === 0) return { pruned: 0 }
    const now = new Date()
    const pruned = await (input.em ?? this.em).nativeUpdate(
      AccessScopeGrant,
      buildSsoGrantPruneFilter(input.tenantId, assignmentIds),
      { deletedAt: now, updatedAt: now },
    )
    if (pruned > 0 && this.invalidateCache) {
      await this.invalidateCache({ userId: input.userId, tenantId: input.tenantId })
    }
    return { pruned }
  }
}
