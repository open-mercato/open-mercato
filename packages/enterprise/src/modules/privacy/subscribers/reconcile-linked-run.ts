import type { SubscriberContext } from '@open-mercato/events'
import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import { isValidUuid } from '../lib/access'
import type { PrivacyRequestService } from '../lib/requestService'

export const metadata = {
  event: 'data_exit.run.*',
  persistent: false,
  id: 'privacy:reconcile-linked-run',
}

export default async function handle(
  payload: { tenantId?: string; organizationId?: string | null; runId?: string },
  ctx: SubscriberContext,
): Promise<void> {
  const { tenantId, organizationId } = ctx
  if (hasDatabaseInferredTenant(ctx) || !tenantId || typeof payload?.runId !== 'string' || !isValidUuid(payload.runId)) return
  if (payload.tenantId !== tenantId || (payload.organizationId ?? null) !== (organizationId ?? null)) return
  const service = ctx.resolve<PrivacyRequestService>('privacyRequestService')
  await service.reconcileLinkedRun?.({ tenantId, organizationId: organizationId ?? null }, payload.runId)
}
