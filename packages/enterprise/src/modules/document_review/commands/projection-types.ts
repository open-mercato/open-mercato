import type { EventPayload } from '@open-mercato/shared/modules/events'
import type { DocumentReviewEventId } from '../events'

export type DocumentReviewEventProjection = {
  kind: 'event'
  eventId: DocumentReviewEventId
  tenantId: string
  organizationId: string
  payload: EventPayload
}

export type DocumentReviewProjectedCommandResult = {
  projections?: DocumentReviewEventProjection[]
}

export type DocumentReviewProjectionUndoPayload = {
  projectionsAfterUndo?: DocumentReviewEventProjection[]
}
