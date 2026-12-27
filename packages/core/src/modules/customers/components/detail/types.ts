"use client"

import type { InteractionBodyFormat } from '../../data/validators'

export type Translator = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string

export type TagSummary = { id: string; label: string; color?: string | null }

export type AddressSummary = {
  id: string
  name?: string | null
  purpose?: string | null
  companyName?: string | null
  addressLine1: string
  addressLine2?: string | null
  buildingNumber?: string | null
  flatNumber?: string | null
  city?: string | null
  region?: string | null
  postalCode?: string | null
  country?: string | null
  isPrimary?: boolean
}

export type CommentSummary = {
  id: string
  body: string
  createdAt: string
  authorUserId?: string | null
  authorName?: string | null
  authorEmail?: string | null
  dealId?: string | null
  dealTitle?: string | null
  appearanceIcon?: string | null
  appearanceColor?: string | null
}

export type ActivityCustomFieldEntry = {
  key: string
  label: string
  value: unknown
  kind?: string | null
  multi?: boolean
}

export type ActivitySummary = {
  id: string
  activityType: string
  subject?: string | null
  body?: string | null
  bodyFormat?: InteractionBodyFormat | null
  occurredAt?: string | null
  createdAt: string
  updatedAt?: string | null
  appearanceIcon?: string | null
  appearanceColor?: string | null
  entityId?: string | null
  authorUserId?: string | null
  authorName?: string | null
  authorEmail?: string | null
  dealId?: string | null
  dealTitle?: string | null
  customValues?: Record<string, unknown> | null
  customFields?: ActivityCustomFieldEntry[]
}

export type DealCustomFieldEntry = {
  key: string
  label?: string | null
  value: unknown
  kind?: string | null
  multi?: boolean
}

export type DealSummary = {
  id: string
  title: string
  status?: string | null
  pipelineStage?: string | null
  pipelineId?: string | null
  pipelineStageId?: string | null
  valueAmount?: number | string | null
  valueCurrency?: string | null
  probability?: number | string | null
  expectedCloseAt?: string | null
  closedAt?: string | null
  description?: string | null
  ownerUserId?: string | null
  source?: string | null
  closureOutcome?: string | null
  lossReasonId?: string | null
  lossNotes?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  customValues?: Record<string, unknown> | null
  customFields?: DealCustomFieldEntry[]
  personIds?: string[]
  companyIds?: string[]
  people?: { id: string; label: string }[]
  companies?: { id: string; label: string }[]
}

export type TodoLinkSummary = {
  id: string
  todoId: string
  todoSource: string
  createdAt: string
  createdByUserId?: string | null
  title?: string | null
  isDone?: boolean | null
  status?: string | null
  priority?: number | null
  severity?: string | null
  description?: string | null
  dueAt?: string | null
  todoOrganizationId?: string | null
  updatedAt?: string | null
  customValues?: Record<string, unknown> | null
  externalHref?: string | null
}

export type InteractionSummary = {
  id: string
  interactionType: string
  title?: string | null
  body?: string | null
  bodyFormat?: InteractionBodyFormat | null
  status: string
  scheduledAt?: string | null
  occurredAt?: string | null
  priority?: number | null
  authorUserId?: string | null
  ownerUserId?: string | null
  appearanceIcon?: string | null
  appearanceColor?: string | null
  source?: string | null
  location?: string | null
  meetingUrl?: string | null
  meetingProvider?: string | null
  meetingDetails?: {
    conferenceId?: string
    entryPoints?: Array<{
      type: 'video' | 'phone' | 'sip' | 'more'
      uri: string
      label?: string
      pin?: string
      regionCode?: string
    }>
    notes?: string
  } | null
  allDay?: boolean | null
  recurrenceRule?: string | null
  recurrenceEnd?: string | null
  entityId?: string | null
  dealId?: string | null
  organizationId?: string | null
  tenantId?: string | null
  authorName?: string | null
  authorEmail?: string | null
  dealTitle?: string | null
  customValues?: Record<string, unknown> | null
  participants?: Array<{ userId?: string; name?: string; email?: string; status?: string }> | null
  reminderMinutes?: number | null
  visibility?: string | null
  linkedEntities?: Array<{ id: string; type: string; label: string }> | null
  guestPermissions?: { canInviteOthers?: boolean; canModify?: boolean; canSeeList?: boolean } | null
  customer?: {
    id: string | null
    displayName: string | null
    kind: string | null
  } | null
  externalMessageId?: string | null
  _integrations?: Record<string, unknown>
  pinned?: boolean
  timezone?: string | null
  duration?: number | null
  createdAt: string
  updatedAt: string
}

export type SectionAction = {
  label: string
  onClick: () => void
  disabled?: boolean
}

export type TabEmptyStateConfig = {
  title: string
  actionLabel: string
  description?: string
}
