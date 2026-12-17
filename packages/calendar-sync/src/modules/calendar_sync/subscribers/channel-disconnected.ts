import { hasCalendarProviderAdapter } from '../lib/provider'
import { enqueueLifecycleReconcile } from '../lib/queues'

export const metadata = {
  event: 'communication_channels.channel.disconnected',
  persistent: true,
  id: 'calendar_sync:channel-disconnected',
}

type ChannelEventPayload = {
  channelId?: string
  id?: string
  providerKey?: string
  tenantId?: string
  organizationId?: string | null
}

export default async function handle(payload: ChannelEventPayload): Promise<void> {
  const channelId = payload.channelId ?? payload.id
  if (!channelId || !payload.tenantId) return
  if (payload.providerKey && !hasCalendarProviderAdapter(payload.providerKey)) return
  await enqueueLifecycleReconcile({
    channelId,
    tenantId: payload.tenantId,
    organizationId: payload.organizationId ?? null,
  })
}
