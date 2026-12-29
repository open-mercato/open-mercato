import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { User } from '../../auth/data/entities'

export type ValidateRecipientUsersOptions = {
  /**
   * Allow soft-deleted users that still belong to the same tenant.
   * Used for server-side channel ingest (`inboundFromChannel`) so incoming
   * customer mail addressed to a deleted conversation assignee is not dropped,
   * while still enforcing the tenant boundary.
   */
  allowDeleted?: boolean
}

async function createInvalidRecipientsError(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  const error = translate('messages.errors.invalidRecipients', 'One or more recipients are invalid.')
  return new CrudHttpError(400, {
    error,
    fieldErrors: { recipients: error },
  })
}

/**
 * Verifies that every recipient user ID resolves to a user in `tenantId`.
 * Returns an identical HTTP 400 error whether a user ID belongs to another
 * tenant, is soft-deleted (unless `allowDeleted` is true), or does not exist,
 * preventing cross-tenant user existence probing (#14638).
 */
export async function assertTenantRecipientUsers(
  em: EntityManager,
  tenantId: string,
  recipientUserIds: readonly string[],
  options: ValidateRecipientUsersOptions = {},
): Promise<void> {
  const uniqueIds = Array.from(new Set(recipientUserIds))
  if (uniqueIds.length === 0) return

  if (!tenantId) {
    throw await createInvalidRecipientsError()
  }

  const where: Record<string, unknown> = {
    id: { $in: uniqueIds },
    tenantId,
  }
  if (!options.allowDeleted) {
    where.deletedAt = null
  }

  const users = await em.find(User, where, { fields: ['id', 'tenantId'] })
  const validIds = new Set(
    users
      .filter((user) => user.tenantId === undefined || user.tenantId === tenantId)
      .map((user) => user.id),
  )

  if (!uniqueIds.every((id) => validIds.has(id))) {
    throw await createInvalidRecipientsError()
  }
}

/**
 * Filters a list of candidate user IDs to those that belong to `tenantId`.
 * Used when auto-deriving reply recipients from a pre-existing message so
 * legacy cross-tenant recipient rows are never propagated to new replies.
 */
export async function filterTenantRecipientUserIds(
  em: EntityManager,
  tenantId: string,
  recipientUserIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(recipientUserIds))
  if (uniqueIds.length === 0 || !tenantId) return []

  const users = await em.find(User, { id: { $in: uniqueIds }, tenantId }, { fields: ['id', 'tenantId'] })
  const validIds = new Set(
    users
      .filter((user) => user.tenantId === undefined || user.tenantId === tenantId)
      .map((user) => user.id),
  )
  return uniqueIds.filter((id) => validIds.has(id))
}
