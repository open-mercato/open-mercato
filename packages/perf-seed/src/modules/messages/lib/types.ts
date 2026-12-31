import type {
  BatchRange,
  PerfManifestBase,
  PerfSeedDatabase,
  PerfSeedDb,
  PerfTier,
  ScopeMode,
  SeedIdentityBase,
  SeedPerfExitCode,
  SeedScope,
  SeedStateFile,
  SqlRow,
  SqlValue,
  TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import { PERF_TIERS, SEED_PERF_EXIT } from '@open-mercato/shared/lib/perfSeed'
import type {
  EmailDeliveryRoute,
  ExternalParticipantDeliveryStatus,
  ExternalParticipantRole,
  MessageBodyFormat,
  MessagePriority,
  MessageStatus,
  RecipientStatus,
  RecipientType,
} from '@open-mercato/core/modules/messages/data/entities'
import type { MessageTypeId, PerfProfile } from './profile'

export {
  PERF_TIERS,
  SEED_PERF_EXIT,
  type BatchRange,
  type EmailDeliveryRoute,
  type ExternalParticipantDeliveryStatus,
  type ExternalParticipantRole,
  type MessageBodyFormat,
  type MessagePriority,
  type MessageStatus,
  type PerfManifestBase,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type PerfTier,
  type RecipientStatus,
  type RecipientType,
  type ScopeMode,
  type SeedIdentityBase,
  type SeedPerfExitCode,
  type SeedScope,
  type SeedStateFile,
  type SqlRow,
  type SqlValue,
  type TableSchemaInfo,
}

export const MESSAGE_SEED_SUITE = 'messages' as const

/**
 * Insert order for all tables covered by `yarn perf:seed messages`.
 * `messages` MUST be inserted first because `message_external_participants` has
 * an explicit foreign key (`message_id -> messages.id`) and child tables link by `message_id`.
 */
export const MESSAGE_SEED_TABLES = [
  'messages',
  'message_recipients',
  'message_channel_inbox_states',
  'message_objects',
  'message_access_tokens',
  'message_confirmations',
  'message_external_participants',
  'message_external_recipient_days',
  'message_external_email_windows',
] as const

export type MessageSeedTable = (typeof MESSAGE_SEED_TABLES)[number]

export type ManifestCounts = Record<MessageSeedTable, number>

export function emptyManifestCounts(): ManifestCounts {
  return {
    messages: 0,
    message_recipients: 0,
    message_channel_inbox_states: 0,
    message_objects: 0,
    message_access_tokens: 0,
    message_confirmations: 0,
    message_external_participants: 0,
    message_external_recipient_days: 0,
    message_external_email_windows: 0,
  }
}

export const MESSAGES_JSONB_COLUMNS: Record<string, ReadonlySet<string>> = {
  messages: new Set(['action_data', 'action_result', 'sender_delivery_options']),
  message_objects: new Set(['entity_snapshot']),
}

export const ENCRYPTION_ENTITY_BY_TABLE: Partial<Record<MessageSeedTable, string>> = {
  messages: 'messages:message',
  message_external_participants: 'messages:message_external_participant',
}

export type ThreadBucket = 'single' | 'short' | 'medium' | 'long'

export type MessageChannelMode =
  | 'internal'
  | 'internal_with_email'
  | 'public_outbound'
  | 'public_inbound_channel'

export type MessageSeedIdentity = SeedIdentityBase & {
  threadCount: number
}

export type MessageSeedProgress = {
  nextThreadIndex: number
}

export type MessageSeedState = SeedStateFile<
  MessageSeedIdentity,
  MessageSeedProgress,
  ManifestCounts
>

export type MessageSeedRefs = {
  owners: string[]
}

export type GeneratorContext = {
  profile: PerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  scope: SeedScope
  threadCount: number
  scale?: number
  refs: MessageSeedRefs
  hashToken?: (rawToken: string) => string
}

export type ThreadPlan = {
  threadIndex: number
  rootMessageId: string
  threadId: string | null
  messageType: MessageTypeId
  rootStatus: MessageStatus
  priority: MessagePriority
  channelMode: MessageChannelMode
  visibility: 'public' | 'internal'
  bucket: ThreadBucket
  messageCount: number
  senderUserId: string
  subjectTopic: string
  subjectKeyword: string
  uniqueToken: string | null
  hasObjects: boolean
  hasActionData: boolean
  isConfirmed: boolean
  hasAccessTokens: boolean
  hasChannelInboxState: boolean
  hasExternalParticipants: boolean
  externalEmail: string | null
  externalEmailPrefix: string | null
  externalName: string | null
  emitsEmailWindow: boolean
  isRecent: boolean
  isHot: boolean
}

export type GeneratedBatch = {
  rows: Record<MessageSeedTable, SqlRow[]>
}

export type ThreadBundle = {
  plan: ThreadPlan
  rows: Record<MessageSeedTable, SqlRow[]>
}
