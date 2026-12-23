import { z } from 'zod'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('communication_channels').child({ component: 'accepted-outbound-delivery' })
const providerIdentifier = z.string().max(1024).refine((value) => !/\s/.test(value))
const MAX_RECEIPT_PARTICIPANTS = 500
export const MAX_RECEIPT_PARTICIPANT_ERROR_LENGTH = 1000
const participantError = z.string().max(MAX_RECEIPT_PARTICIPANT_ERROR_LENGTH)
const participantAddresses = z.array(z.string().max(320)).max(MAX_RECEIPT_PARTICIPANTS)

/**
 * Participant outcome of an accepted send, replayed on a resumed persistence so
 * the claimed participants are settled without sending again.
 */
const acceptedParticipantsSchema = z.object({
  claimedUntil: z.string().datetime().nullable(),
  to: participantAddresses,
  cc: participantAddresses,
  sent: z.array(z.string().uuid()).max(MAX_RECEIPT_PARTICIPANTS),
  failed: z.array(z.object({ id: z.string().uuid(), error: participantError })).max(MAX_RECEIPT_PARTICIPANTS),
  retry: z
    .array(z.object({ id: z.string().uuid(), error: participantError, nextAttemptAt: z.string().datetime() }))
    .max(MAX_RECEIPT_PARTICIPANTS),
})

export const acceptedOutboundDeliverySchema = z.object({
  messageId: z.string().uuid(),
  channelLinkId: z.string().uuid(),
  channelId: z.string().uuid(),
  status: z.enum(['sent', 'queued', 'pending']),
  externalMessageId: providerIdentifier,
  providerMessageId: providerIdentifier.optional(),
  providerConversationId: providerIdentifier.optional(),
  messageIdHeader: providerIdentifier.optional(),
  providerTimestamp: z.string().datetime(),
  participants: acceptedParticipantsSchema.optional(),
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
