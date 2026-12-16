import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { isClientModuleEnabled } from '@open-mercato/ui/backend/modules/isClientModuleEnabled'

export type ConversationItem = {
  id: string
  bindingId: string
  bindingName: string | null
  bindingKey: string | null
  status: string
  outcome: string | null
  channel: string
  subjectEntityType: string | null
  subjectId: string | null
  agentRunId: string | null
  phoneCallId: string | null
  remoteConversationId: string | null
  lastError: string | null
  requestedAt: string | null
  answeredAt: string | null
  endedAt: string | null
  deadlineAt: string | null
  createdAt: string | null
  updatedAt: string | null
}

export type ConversationReceipt = {
  eventType: string
  status: string
  receivedAt: string | null
  processedAt: string | null
}

export type ConversationListResponse = { items: ConversationItem[]; total: number }
export type ConversationDetailResponse = { conversation: ConversationItem; receipts: ConversationReceipt[] }

const STATUS_TONE: Record<string, StatusBadgeVariant> = {
  requested: 'info',
  in_progress: 'info',
  ending: 'warning',
  completed: 'success',
  declined: 'neutral',
  missed: 'warning',
  failed: 'error',
  expired: 'error',
}

export function conversationStatusTone(status: string): StatusBadgeVariant {
  return STATUS_TONE[status] ?? 'neutral'
}

export function conversationHref(id: string): string {
  return `/backend/elevenlabs/conversations/${encodeURIComponent(id)}`
}

export function agentRunHref(runId: string): string {
  return `/backend/traces/${encodeURIComponent(runId)}`
}

export function phoneCallHref(phoneCallId: string): string {
  return `/backend/phone_calls/${encodeURIComponent(phoneCallId)}`
}

const PERSON_SUBJECT_TYPES = new Set(['customers:person', 'customers.person', 'customers:customer_person_profile'])
const COMPANY_SUBJECT_TYPES = new Set(['customers:company', 'customers.company', 'customers:customer_company_profile'])

export function subjectHref(entityType: string | null, id: string | null): string | null {
  if (!entityType || !id) return null
  if (isClientModuleEnabled('customers') === false) return null
  if (PERSON_SUBJECT_TYPES.has(entityType)) return `/backend/customers/people-v2/${encodeURIComponent(id)}`
  if (COMPANY_SUBJECT_TYPES.has(entityType)) return `/backend/customers/companies-v2/${encodeURIComponent(id)}`
  return null
}

export function durationSeconds(item: Pick<ConversationItem, 'answeredAt' | 'endedAt'>): number | null {
  if (!item.answeredAt || !item.endedAt) return null
  const seconds = (Date.parse(item.endedAt) - Date.parse(item.answeredAt)) / 1000
  return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds) : null
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null) return '—'
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
}
