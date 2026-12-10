import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { ApiKey } from '@open-mercato/core/modules/api_keys/data/entities'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const userIdSchema = z.string().uuid()

export type UserDisplayNames = Record<string, string>

export type UserDisplayNameScope = {
  tenantId: string
  organizationId?: string | null
}

/**
 * Display names (user name, else email, else API-key label) for user ids recorded on
 * a run's records. Names are encrypted at rest, so they are resolved server-side.
 * The lookup is bound to the caller's tenant: ids can come from ingested span
 * attributes, so an id of a user or API key in another tenant resolves to nothing.
 * Non-uuid markers (e.g. `rule:threshold`) are skipped; an id with no resolvable
 * name is absent from the map.
 */
export async function loadUserDisplayNames(
  em: EntityManager,
  scope: UserDisplayNameScope,
  userIds: Iterable<string | null | undefined>,
): Promise<UserDisplayNames> {
  const ids = new Set<string>()
  for (const id of userIds) {
    const parsed = userIdSchema.safeParse(id)
    if (parsed.success) ids.add(parsed.data)
  }
  if (ids.size === 0) return {}
  const decryptionScope = { tenantId: scope.tenantId, organizationId: scope.organizationId ?? null }
  const users = await findWithDecryption(
    em,
    User,
    { id: { $in: [...ids] }, tenantId: scope.tenantId, deletedAt: null },
    undefined,
    decryptionScope,
  )
  const names: UserDisplayNames = {}
  for (const user of users) {
    const display = typeof user.name === 'string' && user.name.length ? user.name : user.email
    if (display) names[String(user.id)] = display
  }
  const unresolved = [...ids].filter((id) => !names[id])
  if (unresolved.length === 0 || !getEntityIds(false).api_keys?.api_key) return names
  const apiKeys = await findWithDecryption(
    em,
    ApiKey,
    { id: { $in: unresolved }, tenantId: scope.tenantId },
    undefined,
    decryptionScope,
  )
  if (apiKeys.length === 0) return names
  const { translate } = await resolveTranslations()
  for (const apiKey of apiKeys) {
    names[String(apiKey.id)] = apiKey.deletedAt
      ? translate('audit_logs.actor.api_key_revoked', 'API key: {name} (revoked)', { name: apiKey.name })
      : translate('audit_logs.actor.api_key', 'API key: {name}', { name: apiKey.name })
  }
  return names
}

export function displayNameOf(names: UserDisplayNames, userId: string | null | undefined): string | null {
  return userId ? names[userId] ?? null : null
}
