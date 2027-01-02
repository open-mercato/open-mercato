import type { EntityManager } from '@mikro-orm/postgresql'
import { Role } from '@open-mercato/core/modules/auth/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { ApiKey } from '../data/entities'

export type ApiKeyRoleRef = { id: string; name: string | null }

/** What the action log may hold about a key. Never add the secret, its hash or a session token. */
export type ApiKeyAuditSnapshot = {
  id: string
  name: string
  keyPrefix: string
  tenantId: string | null
  organizationId: string | null
  roles: ApiKeyRoleRef[]
  expiresAt: string | null
}

type ApiKeyAuditSource = Pick<ApiKey, 'id' | 'name' | 'keyPrefix' | 'tenantId' | 'organizationId' | 'expiresAt'>

export function buildApiKeyAuditSnapshot(key: ApiKeyAuditSource, roles: ApiKeyRoleRef[]): ApiKeyAuditSnapshot {
  return {
    id: String(key.id),
    name: key.name,
    keyPrefix: key.keyPrefix,
    tenantId: key.tenantId ?? null,
    organizationId: key.organizationId ?? null,
    roles,
    expiresAt: key.expiresAt ? new Date(key.expiresAt).toISOString() : null,
  }
}

export async function loadApiKeyAuditSnapshots(
  em: EntityManager,
  keys: readonly ApiKey[],
): Promise<ApiKeyAuditSnapshot[]> {
  const roleIds = Array.from(new Set(keys.flatMap((key) => key.rolesJson ?? []).map(String)))
  const roles = roleIds.length
    ? await findWithDecryption(
        em,
        Role,
        { id: { $in: roleIds } },
        {},
        { tenantId: keys[0]?.tenantId ?? null, organizationId: null },
      )
    : []
  const roleNames = new Map(roles.map((role) => [String(role.id), role.name ?? null]))
  return keys.map((key) => buildApiKeyAuditSnapshot(
    key,
    (key.rolesJson ?? []).map((id) => ({ id: String(id), name: roleNames.get(String(id)) ?? null })),
  ))
}
