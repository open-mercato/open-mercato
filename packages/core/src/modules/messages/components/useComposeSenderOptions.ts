import { useQuery } from '@tanstack/react-query'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { MessageSenderOption } from '@open-mercato/ui/backend/messages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

export function useComposeSenderOptions(enabled = true) {
  const scopeVersion = useOrganizationScopeVersion()
  const { data } = useQuery({
    queryKey: ['messages', 'composeSenderOptions', scopeVersion],
    enabled,
    queryFn: async () => {
      try {
        const response = await apiCall<{ items?: MessageSenderOption[] }>('/api/messages/sender-options', {
          method: 'GET',
          headers: { 'x-om-forbidden-redirect': '0', 'x-om-unauthorized-redirect': '0' },
        })
        return response.ok && Array.isArray(response.result?.items) ? response.result.items : []
      } catch (error) {
        reportTelemetryError(error, { module: 'messages', code: 'messages.compose_sender_options_failed' })
        return []
      }
    },
  })
  return enabled ? data : undefined
}
