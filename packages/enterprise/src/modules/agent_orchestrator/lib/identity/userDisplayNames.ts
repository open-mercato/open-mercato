import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { loadAuditLogDisplayMaps } from '@open-mercato/core/modules/audit_logs/api/audit-logs/display'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

const userIdSchema = z.string().uuid()

export type UserDisplayNames = Record<string, string>

/**
 * Display names (user name, else email, else API-key label) for user ids taken from
 * records the caller already loaded under its tenant/org scope. Names are encrypted
 * at rest, so they are resolved server-side through the audit-log display loader.
 * Non-uuid markers (e.g. `rule:threshold`) are skipped; an id with no resolvable
 * name is absent from the map.
 */
export async function loadUserDisplayNames(
  em: EntityManager,
  userIds: Iterable<string | null | undefined>,
): Promise<UserDisplayNames> {
  const ids = new Set<string>()
  for (const id of userIds) {
    const parsed = userIdSchema.safeParse(id)
    if (parsed.success) ids.add(parsed.data)
  }
  if (ids.size === 0) return {}
  const { translate } = await resolveTranslations()
  const { users } = await loadAuditLogDisplayMaps(
    em,
    { userIds: ids, tenantIds: [], organizationIds: [] },
    { translate },
  )
  const names: UserDisplayNames = {}
  for (const id of ids) {
    const name = users[id]
    if (name && name !== id) names[id] = name
  }
  return names
}

export function displayNameOf(names: UserDisplayNames, userId: string | null | undefined): string | null {
  return userId ? names[userId] ?? null : null
}
