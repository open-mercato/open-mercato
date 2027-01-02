import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ActionLogService } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import { lockAuthorizationApiKeyRows } from '@open-mercato/core/modules/auth/lib/authorizationStateLocks'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { ApiKey } from '../data/entities'
import { loadApiKeyAuditSnapshots } from './auditSnapshot'
import { hasMcpTransportKeyShape } from './mcpTransportKey'

export type ApiKeyRevocationLog = Pick<ActionLogService, 'log'>

/**
 * Only `sessionUserId` says that a key acts as a user. `createdBy` records who issued an
 * organization key, which has to keep working whatever happens to that person's password.
 */
async function findUserBoundApiKeyIds(em: EntityManager, userId: string): Promise<string[]> {
  if (!getEntityIds(false).api_keys?.api_key) return []
  const keys = await em.find(ApiKey, {
    sessionUserId: userId,
    deletedAt: null,
    $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
  } as FilterQuery<ApiKey>, { orderBy: { id: 'ASC' } })
  return keys.map((key) => String(key.id))
}

/** Authorization locks are ordered keys, users, roles: call this before locking the user row. */
export async function lockUserBoundApiKeys(em: EntityManager, userId: string): Promise<void> {
  await lockAuthorizationApiKeyRows(em, await findUserBoundApiKeyIds(em, userId))
}

/**
 * Revokes the keys that act as a user whose password changed, and records each one.
 *
 * Run it in the transaction that changes the password, after the user's sessions are deleted:
 * issuing a personal key locks its session row, so a key issued at the same moment is either
 * visible here or refused there. Authentication re-reads the key row on every request, so no
 * cache has to be cleared.
 */
export async function revokeUserBoundApiKeys(
  em: EntityManager,
  input: { userId: string; actorUserId: string | null; actionLog?: ApiKeyRevocationLog | null },
): Promise<void> {
  const ids = await findUserBoundApiKeyIds(em, input.userId)
  if (!ids.length) return
  const locked = await lockAuthorizationApiKeyRows(em, ids)
  // An MCP transport key has no roles and therefore no rights of its own, so it stays connected.
  const revoked = locked.filter((key) => (
    !key.deletedAt && key.sessionUserId === input.userId && !hasMcpTransportKeyShape(key)
  ))
  if (!revoked.length) return
  const snapshots = await loadApiKeyAuditSnapshots(em, revoked)
  const revokedAt = new Date()
  for (const key of revoked) key.deletedAt = revokedAt
  await em.flush()

  if (!input.actionLog) return
  const { translate } = await resolveTranslations()
  const actionLabel = translate('api_keys.audit.revokedAfterPasswordChange', 'API key revoked after a password change')
  for (const snapshot of snapshots) {
    await input.actionLog.log({
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      actorUserId: input.actorUserId,
      commandId: 'api_keys.keys.delete',
      actionLabel,
      resourceKind: 'api_keys.key',
      resourceId: snapshot.id,
      relatedResourceKind: 'auth.user',
      relatedResourceId: input.userId,
      snapshotBefore: snapshot,
      context: { reason: 'password_changed' },
    }, em)
  }
}
