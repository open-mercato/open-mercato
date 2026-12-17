import type { EntityManager } from '@mikro-orm/postgresql'
import { readAuthUserDeletedPayload } from '@open-mercato/shared/lib/auth/userDeletedEvent'
import type { CredentialsService } from '../lib/credentials-service'
import { deleteIntegrationCredentialsForUser } from '../lib/privacy'

export const metadata = {
  event: 'auth.user.deleted',
  persistent: true,
  id: 'integrations:user-deleted-cleanup',
}

type SubscriberContext = {
  resolve: <T = unknown>(name: string) => T
}

export default async function handler(
  payload: unknown,
  ctx: SubscriberContext,
): Promise<void> {
  const parsed = readAuthUserDeletedPayload(payload)
  if (!parsed) return

  let credentialsService: Pick<CredentialsService, 'deleteForUser'> | null = null
  try {
    const resolved = ctx.resolve<Pick<CredentialsService, 'deleteForUser'>>('integrationCredentialsService')
    if (typeof resolved?.deleteForUser === 'function') {
      credentialsService = resolved
    }
  } catch {
    credentialsService = null
  }

  if (credentialsService) {
    await credentialsService.deleteForUser({
      tenantId: parsed.tenantId,
      userId: parsed.id,
    })
    return
  }

  const em = (ctx.resolve('em') as EntityManager).fork()
  await deleteIntegrationCredentialsForUser(em, { tenantId: parsed.tenantId }, parsed.id)
}
