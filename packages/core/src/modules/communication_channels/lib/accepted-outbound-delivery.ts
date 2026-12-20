import { z } from 'zod'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('communication_channels').child({ component: 'accepted-outbound-delivery' })
const providerIdentifier = z.string().max(1024).refine((value) => !/\s/.test(value))

export const acceptedOutboundDeliverySchema = z.object({
  messageId: z.string().uuid(),
  channelLinkId: z.string().uuid(),
  channelId: z.string().uuid(),
  status: z.enum(['sent', 'queued']),
  externalMessageId: providerIdentifier,
  providerMessageId: providerIdentifier.optional(),
  providerConversationId: providerIdentifier.optional(),
  messageIdHeader: providerIdentifier.optional(),
  providerTimestamp: z.string().datetime(),
})

export type AcceptedOutboundDelivery = z.infer<typeof acceptedOutboundDeliverySchema>

export class AcceptedOutboundPersistenceError extends Error {
  constructor(
    readonly receipt: AcceptedOutboundDelivery | undefined,
    readonly transient: boolean,
  ) {
    super('[internal] Could not persist accepted outbound delivery')
  }
}

type FailureStage = 'persistence' | 'sent_event' | 'retry_enqueue'

export function reportAcceptedOutboundFailure(
  stage: FailureStage,
  attributes: { messageId?: string; channelLinkId?: string; jobId?: string; attempt?: number },
): void {
  const error = new Error(`[internal] Accepted outbound delivery: ${stage} failed`)
  logger.error(error.message, attributes)
  try {
    getTelemetryRuntime()?.reportError(error, {
      module: 'communication_channels',
      code: `communication_channels.accepted_outbound_${stage}_failed`,
      attributes,
    })
  } catch {
    logger.warn('could not report accepted outbound delivery failure to telemetry', attributes)
  }
}
