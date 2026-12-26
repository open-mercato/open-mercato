import type {
  MessagePriority,
  MessageStatus,
  PerfTier,
  ThreadBucket,
  MessageChannelMode,
} from './types'

export const PERF_PROFILE_IDS = ['perf-v1'] as const
export type PerfProfileId = (typeof PERF_PROFILE_IDS)[number]

/**
 * Registered message types from `packages/core/src/modules/messages/message-types.ts`.
 */
export const REGISTERED_MESSAGE_TYPES = [
  'default',
  'messages.confirmation',
  'messages.defaultWithObjects',
] as const
export type MessageTypeId = (typeof REGISTERED_MESSAGE_TYPES)[number]

export const MESSAGE_PRIORITIES: readonly MessagePriority[] = [
  'low',
  'normal',
  'high',
  'urgent',
] as const

export const MESSAGE_STATUSES: readonly MessageStatus[] = [
  'sent',
  'draft',
  'scheduled',
  'releasing',
] as const

export const THREAD_BUCKETS: readonly ThreadBucket[] = [
  'single',
  'short',
  'medium',
  'long',
] as const

export type BucketMessageRange = {
  min: number
  max: number
}

export type PerfProfile = {
  id: PerfProfileId
  tierThreads: Record<PerfTier, number>
  bucketRanges: Record<ThreadBucket, BucketMessageRange>
  /** Heavy owner share (Zipf-concentrated senders/recipients for hot inbox testing). */
  heavyOwnerRatio: number
  heavyOwnerTrafficShare: number
  /** Cap on per-bucket/per-status catalog sample arrays for k6. */
  catalogCap: number
  hotSetCap: number
  recentSetCap: number
  /** Maximum number of historical `message_external_email_windows` rows per run. */
  emailWindowLimit: number
  /** Days before anchor spanned by historical message timestamps. */
  historyWindowDays: number
  /** Days before anchor considered "recent" for catalog sampling. */
  recentWindowDays: number
  /** Fraction (1 in N) of threads that include a guaranteed-unique search token. */
  uniqueTokenStride: number
}

/**
 * Frozen `perf-v1` performance profile for the `messages` module.
 * Every distribution is interleaved via small modulo cycles / per-item RNG
 * so small-scale runs (`--tier XS --scale 0.1`) still exercise every message type,
 * status, priority, visibility, thread bucket, confirmation, object, token,
 * channel inbox state, and external participant delivery status.
 */
export const PERF_PROFILES: Record<PerfProfileId, PerfProfile> = {
  'perf-v1': {
    id: 'perf-v1',
    tierThreads: {
      XS: 250,
      S: 2_500,
      M: 15_000,
      L: 50_000,
    },
    bucketRanges: {
      single: { min: 1, max: 1 },
      short: { min: 2, max: 3 },
      medium: { min: 4, max: 6 },
      long: { min: 8, max: 12 },
    },
    heavyOwnerRatio: 0.2,
    heavyOwnerTrafficShare: 0.65,
    catalogCap: 100,
    hotSetCap: 50,
    recentSetCap: 50,
    emailWindowLimit: 64,
    historyWindowDays: 180,
    recentWindowDays: 14,
    uniqueTokenStride: 5,
  },
}

/**
 * Interleaved 12-slot root status cycle (75% sent, 8.3% draft, 8.3% scheduled, 8.3% releasing).
 * Indices 0..8 are sent so even tiny prefixes cover types/buckets on sent threads, while
 * indices 9, 10, 11 guarantee draft, scheduled, and releasing appear by thread 12.
 */
export const ROOT_STATUS_CYCLE: readonly MessageStatus[] = [
  'sent',
  'sent',
  'sent',
  'sent',
  'sent',
  'sent',
  'sent',
  'sent',
  'sent',
  'draft',
  'scheduled',
  'releasing',
] as const

/**
 * Interleaved 10-slot message type cycle (60% default, 20% confirmation, 20% defaultWithObjects).
 * All three registered message types appear within the first 3 threads.
 */
export const MESSAGE_TYPE_CYCLE: readonly MessageTypeId[] = [
  'default',
  'messages.confirmation',
  'messages.defaultWithObjects',
  'default',
  'default',
  'messages.confirmation',
  'default',
  'messages.defaultWithObjects',
  'default',
  'default',
] as const

/**
 * Interleaved 8-slot priority cycle (50% normal, 25% high, 12.5% low, 12.5% urgent).
 */
export const PRIORITY_CYCLE: readonly MessagePriority[] = [
  'normal',
  'normal',
  'high',
  'low',
  'normal',
  'high',
  'normal',
  'urgent',
] as const

/**
 * Interleaved 16-slot thread bucket cycle for sent threads
 * (50% single, 25% short, 18.75% medium, 6.25% long).
 * Index 7 is `long` (and `sent` under mod 12), so every run with >= 8 threads gets all 4 buckets.
 */
export const THREAD_BUCKET_CYCLE: readonly ThreadBucket[] = [
  'single',
  'short',
  'single',
  'medium',
  'single',
  'short',
  'single',
  'long',
  'single',
  'short',
  'single',
  'medium',
  'single',
  'short',
  'single',
  'medium',
] as const

/**
 * Interleaved 8-slot channel/visibility cycle:
 * 50% internal, 12.5% internal_with_email, 25% public_outbound, 12.5% public_inbound_channel.
 */
export const CHANNEL_MODE_CYCLE: readonly MessageChannelMode[] = [
  'internal',
  'internal',
  'internal',
  'public_outbound',
  'public_inbound_channel',
  'internal',
  'public_outbound',
  'internal_with_email',
] as const

export const UNIQUE_SUBJECT_PREFIX = 'ommsguniq'

export const SUBJECT_TOPICS = [
  'Order fulfillment follow-up',
  'Quarterly billing reconciliation',
  'Shipment delay escalation',
  'Vendor contract renewal',
  'Warehouse receiving discrepancy',
  'Customer onboarding checklist',
  'Invoice dispute review',
  'Return authorization request',
  'Support ticket handoff',
  'Catalog pricing update',
  'Compliance audit confirmation',
  'Account provisioning notice',
] as const

export const SUBJECT_KEYWORDS = [
  'Fulfillment',
  'Reconciliation',
  'Escalation',
  'Renewal',
  'Discrepancy',
  'Onboarding',
  'Dispute',
  'Authorization',
  'Handoff',
  'Pricing',
  'Compliance',
  'Provisioning',
] as const

/**
 * Distinct prefix heads used to construct predictable prefix search terms in `catalog.json`.
 * Kept disjoint from `UNIQUE_SUBJECT_PREFIX` and `NO_MATCH_TERMS`.
 */
export const SUBJECT_PREFIX_HEADS = [
  'Fulfill',
  'Reconcil',
  'Escalat',
  'Renew',
  'Discrep',
  'Onboard',
  'Disput',
  'Authoriz',
  'Handof',
  'Complian',
] as const

export const NO_MATCH_TERMS = [
  'zzqnomatchmsgalpha99',
  'zzqnomatchmsgbeta88',
  'zzqnomatchmsggamma77',
  'zzqnomatchmsgdelta66',
] as const

export const BODY_SNIPPETS = [
  'Please review the attached operational notes and confirm next steps before end of day.',
  'Customer operations flagged a schedule change that requires cross-team coordination.',
  'We updated the line-item summary and recorded the latest carrier status update.',
  'Action requested: verify the figures below and respond directly in this thread.',
  'Summary of today’s call with stakeholders regarding delivery milestones and SLA targets.',
  'All preliminary checks passed; awaiting final confirmation before closing the workflow.',
  'Attached references cover the current billing cycle and outstanding reconciliation items.',
  'Escalating to priority queue due to approaching fulfillment cutoff window.',
] as const

export const REPLY_SNIPPETS = [
  'Thanks for the update — reviewing the details now and will follow up shortly.',
  'Confirmed on our side. Inventory and dispatch teams have been notified.',
  'Could you double-check the reference number from the previous batch?',
  'Looks good to proceed. Marking this item ready for final sign-off.',
  'Following up with revised timing after checking with the regional hub.',
  'Acknowledged — documented the outcome and shared with the account lead.',
] as const

export const EXTERNAL_FIRST_NAMES = [
  'Elena',
  'Marcus',
  'Priya',
  'Jonas',
  'Camille',
  'Hector',
  'Sora',
  'Nadia',
  'Lukas',
  'Amina',
  'Tessa',
  'Dario',
] as const

export const EXTERNAL_LAST_NAMES = [
  'Vargas',
  'Lindqvist',
  'Patel',
  'Kowalski',
  'Moreau',
  'Navarro',
  'Takahashi',
  'Benali',
  'Novak',
  'Diallo',
  'Fletcher',
  'Conti',
] as const

export const EXTERNAL_DOMAINS = [
  'northwind-logistics.example',
  'brightside-supply.example',
  'harborview-ops.example',
  'copperleaf-partners.example',
  'meridian-retail.example',
  'summit-freight.example',
] as const

export const OBJECT_ENTITY_SPECS = [
  { entityModule: 'sales', entityType: 'sales:sales_order', labelPrefix: 'Order', actionType: 'review', actionLabel: 'Review order' },
  { entityModule: 'customers', entityType: 'customers:customer_entity', labelPrefix: 'Account', actionType: 'verify', actionLabel: 'Verify account' },
  { entityModule: 'catalog', entityType: 'catalog:catalog_product', labelPrefix: 'Product', actionType: 'approve', actionLabel: 'Approve listing' },
  { entityModule: 'sales', entityType: 'sales:sales_invoice', labelPrefix: 'Invoice', actionType: 'approve', actionLabel: 'Approve invoice' },
] as const

export const EXTERNAL_DELIVERY_ERRORS = [
  '451 4.7.1 Temporary recipient mailbox busy',
  '550 5.1.1 Mailbox unavailable',
  'delivery window exceeded',
] as const
