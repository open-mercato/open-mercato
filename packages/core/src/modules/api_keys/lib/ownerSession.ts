import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Session } from '@open-mercato/core/modules/auth/data/entities'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

/**
 * A key that acts as a user is created only while the session that asks for it is active. Call this
 * in the transaction that creates the key, after the role locks. Callers without a browser session
 * pass no `sessionId` and are not checked.
 */
export async function assertOwnerSessionActive(
  em: EntityManager,
  input: { sessionId: string | null | undefined; userId: string; tenantId: string | null },
): Promise<void> {
  if (!input.sessionId) return
  // A password change deletes the session before it revokes the user's keys, so holding the
  // session row keeps a key from being added in between.
  const session = await findOneWithDecryption(
    em,
    Session,
    { id: input.sessionId, user: input.userId, deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    { tenantId: input.tenantId, organizationId: null },
  )
  if (session) return
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(401, {
    error: translate('api_keys.errors.sessionEnded', 'Your session has ended. Sign in again.'),
  })
}
