import type { FilterQuery } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { ApiKeyPrincipalService, PrincipalScope } from '@open-mercato/shared/lib/auth/principal-service'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ApiKey } from '../data/entities'
import { resolveApiKeyRoleIds } from './sessionKeyRoles'

function normalizeIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return []
  return Array.from(new Set(ids
    .map((id) => typeof id === 'string' ? id.trim() : '')
    .filter(Boolean)))
}

export class DefaultApiKeyPrincipalService implements ApiKeyPrincipalService {
  constructor(private readonly em: EntityManager) {}

  async resolveAssignedRoleIds(apiKeyId: string, scope: PrincipalScope): Promise<string[]> {
    const apiKey = await findOneWithDecryption(
      this.em,
      ApiKey,
      {
        id: apiKeyId,
        tenantId: scope.tenantId,
        deletedAt: null,
        $or: [{ organizationId: null }, { organizationId: scope.organizationId }],
      } as FilterQuery<ApiKey>,
<<<<<<< HEAD
      { fields: ['rolesJson', 'expiresAt', 'tenantId', 'sessionToken', 'sessionUserId', 'sessionSecretEncrypted', 'opencodeSessionId'] as const },
=======
      { fields: ['rolesJson', 'expiresAt', 'tenantId', 'organizationId', 'sessionTokenHash', 'sessionToken', 'sessionUserId', 'sessionSecretEncrypted', 'opencodeSessionId'] as const },
>>>>>>> 78ef1aba6c (fix(sso): revoke session-bound API keys on SCIM deactivation (#14412))
      scope,
    )
    if (!apiKey || (apiKey.expiresAt && apiKey.expiresAt.getTime() <= Date.now())) return []
    return normalizeIds(await resolveApiKeyRoleIds(this.em, apiKey, scope.tenantId))
  }
}
