import {
  buildManifestBase,
  createRng,
  formatAnchorDate,
  type PerfManifestBase,
  type Rng,
} from '@open-mercato/shared/lib/perfSeed'
import { heavyOwnerCount, planThread } from './generator'
import {
  NO_MATCH_TERMS,
  SUBJECT_PREFIX_HEADS,
  type MessageTypeId,
} from './profile'
import {
  MESSAGE_SEED_SUITE,
  type GeneratorContext,
  type ManifestCounts,
  type MessagePriority,
  type MessageStatus,
  type ThreadBucket,
} from './types'

export type SearchTerm = {
  term: string
  expected: number
}

export type PerfCatalog = {
  version: 1
  suite: typeof MESSAGE_SEED_SUITE
  profile: string
  tier: string
  seed: number
  anchor: string
  tenantId: string
  organizationId: string
  threads: {
    byBucket: Record<ThreadBucket, string[]>
    hot: string[]
    recent: string[]
  }
  messages: {
    sample: string[]
    byType: Record<MessageTypeId, string[]>
    byStatus: Record<MessageStatus, string[]>
    byPriority: Record<MessagePriority, string[]>
    byVisibility: {
      internal: string[]
      public: string[]
    }
    withObjects: string[]
    withActions: string[]
    confirmed: string[]
    withAccessTokens: string[]
    withChannelInboxStates: string[]
    withExternalParticipants: string[]
  }
  owners: string[]
  heavyOwners: string[]
  searchTerms: {
    unique: SearchTerm[]
    common: SearchTerm[]
    prefix: SearchTerm[]
    noMatch: SearchTerm[]
  }
  externalEmailPrefixes: string[]
}

export type PerfManifest = PerfManifestBase<ManifestCounts>

const UNIQUE_TERM_LIMIT = 50
const COMMON_TERM_LIMIT = 12
const PREFIX_TERM_LIMIT = 10
const EMAIL_PREFIX_LIMIT = 100

function createCollector<T>(cap: number, rng: Rng): { add: (value: T) => void; values: T[] } {
  const values: T[] = []
  let seen = 0
  return {
    values,
    add(value: T) {
      if (cap <= 0) return
      seen += 1
      if (values.length < cap) {
        values.push(value)
        return
      }
      const slot = rng.int(0, seen - 1)
      if (slot < cap) values[slot] = value
    },
  }
}

function increment(map: Map<string, number>, key: string, delta: number = 1): void {
  map.set(key, (map.get(key) ?? 0) + delta)
}

function topEntries(map: Map<string, number>, limit: number): SearchTerm[] {
  return Array.from(map.entries())
    .sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .slice(0, limit)
    .map(([term, expected]) => ({ term, expected }))
}

export function buildManifest(
  ctx: GeneratorContext,
  counts: ManifestCounts,
  timing: { startedAt: string; finishedAt: Date },
): PerfManifest {
  return buildManifestBase({
    suite: MESSAGE_SEED_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    scale: ctx.scale ?? ctx.threadCount / ctx.profile.tierThreads[ctx.tier],
    scope: ctx.scope,
    counts,
    extraChecksumInputs: { threadCount: ctx.threadCount },
    startedAt: timing.startedAt,
    finishedAt: timing.finishedAt,
  })
}

export function buildCatalog(ctx: GeneratorContext): PerfCatalog {
  const cap = ctx.profile.catalogCap
  const rng = createRng(`${ctx.seed}|catalog|${ctx.profile.id}|${ctx.tier}`)

  const bucketCollectors: Record<ThreadBucket, ReturnType<typeof createCollector<string>>> = {
    single: createCollector<string>(cap, rng),
    short: createCollector<string>(cap, rng),
    medium: createCollector<string>(cap, rng),
    long: createCollector<string>(cap, rng),
  }
  const hotThreads = createCollector<string>(ctx.profile.hotSetCap, rng)
  const recentThreads = createCollector<string>(ctx.profile.recentSetCap, rng)
  const sampleMessages = createCollector<string>(cap, rng)
  const byType: Record<MessageTypeId, ReturnType<typeof createCollector<string>>> = {
    default: createCollector<string>(cap, rng),
    'messages.confirmation': createCollector<string>(cap, rng),
    'messages.defaultWithObjects': createCollector<string>(cap, rng),
  }
  const byStatus: Record<MessageStatus, ReturnType<typeof createCollector<string>>> = {
    sent: createCollector<string>(cap, rng),
    draft: createCollector<string>(cap, rng),
    scheduled: createCollector<string>(cap, rng),
    releasing: createCollector<string>(cap, rng),
  }
  const byPriority: Record<MessagePriority, ReturnType<typeof createCollector<string>>> = {
    low: createCollector<string>(cap, rng),
    normal: createCollector<string>(cap, rng),
    high: createCollector<string>(cap, rng),
    urgent: createCollector<string>(cap, rng),
  }
  const byVisibility = {
    internal: createCollector<string>(cap, rng),
    public: createCollector<string>(cap, rng),
  }
  const withObjects = createCollector<string>(cap, rng)
  const withActions = createCollector<string>(cap, rng)
  const confirmed = createCollector<string>(cap, rng)
  const withAccessTokens = createCollector<string>(cap, rng)
  const withChannelInboxStates = createCollector<string>(cap, rng)
  const withExternalParticipants = createCollector<string>(cap, rng)

  const uniqueTerms = createCollector<SearchTerm>(UNIQUE_TERM_LIMIT, rng)
  const keywordMessageCounts = new Map<string, number>()
  const externalEmailPrefixes = new Set<string>()

  for (let threadIndex = 0; threadIndex < ctx.threadCount; threadIndex += 1) {
    const plan = planThread(ctx, threadIndex)
    if (plan.threadId) {
      bucketCollectors[plan.bucket].add(plan.threadId)
      if (plan.isHot) hotThreads.add(plan.threadId)
      if (plan.isRecent) recentThreads.add(plan.threadId)
    }

    sampleMessages.add(plan.rootMessageId)
    byType[plan.messageType].add(plan.rootMessageId)
    byStatus[plan.rootStatus].add(plan.rootMessageId)
    byPriority[plan.priority].add(plan.rootMessageId)
    byVisibility[plan.visibility].add(plan.rootMessageId)

    if (plan.hasObjects) withObjects.add(plan.rootMessageId)
    if (plan.hasActionData) withActions.add(plan.rootMessageId)
    if (plan.isConfirmed) confirmed.add(plan.rootMessageId)
    if (plan.hasAccessTokens) withAccessTokens.add(plan.rootMessageId)
    if (plan.hasChannelInboxState) withChannelInboxStates.add(plan.rootMessageId)
    if (plan.hasExternalParticipants) withExternalParticipants.add(plan.rootMessageId)

    // Every message in the thread carries the subject keyword in its subject & body.
    increment(keywordMessageCounts, plan.subjectKeyword, plan.messageCount)
    if (plan.uniqueToken) {
      uniqueTerms.add({ term: plan.uniqueToken, expected: plan.messageCount })
    }
    if (plan.externalEmailPrefix && externalEmailPrefixes.size < EMAIL_PREFIX_LIMIT) {
      externalEmailPrefixes.add(plan.externalEmailPrefix)
    }
  }

  const prefixTerms: SearchTerm[] = []
  for (const head of SUBJECT_PREFIX_HEADS) {
    if (prefixTerms.length >= PREFIX_TERM_LIMIT) break
    const lowered = head.toLowerCase()
    let expected = 0
    for (const [keyword, count] of keywordMessageCounts) {
      if (keyword.toLowerCase().startsWith(lowered)) expected += count
    }
    if (expected > 0) {
      prefixTerms.push({ term: head, expected })
    }
  }

  return {
    version: 1,
    suite: MESSAGE_SEED_SUITE,
    profile: ctx.profile.id,
    tier: ctx.tier,
    seed: ctx.seed,
    anchor: formatAnchorDate(ctx.anchor),
    tenantId: ctx.scope.tenantId,
    organizationId: ctx.scope.organizationId,
    threads: {
      byBucket: {
        single: bucketCollectors.single.values,
        short: bucketCollectors.short.values,
        medium: bucketCollectors.medium.values,
        long: bucketCollectors.long.values,
      },
      hot: hotThreads.values,
      recent: recentThreads.values,
    },
    messages: {
      sample: sampleMessages.values,
      byType: {
        default: byType.default.values,
        'messages.confirmation': byType['messages.confirmation'].values,
        'messages.defaultWithObjects': byType['messages.defaultWithObjects'].values,
      },
      byStatus: {
        sent: byStatus.sent.values,
        draft: byStatus.draft.values,
        scheduled: byStatus.scheduled.values,
        releasing: byStatus.releasing.values,
      },
      byPriority: {
        low: byPriority.low.values,
        normal: byPriority.normal.values,
        high: byPriority.high.values,
        urgent: byPriority.urgent.values,
      },
      byVisibility: {
        internal: byVisibility.internal.values,
        public: byVisibility.public.values,
      },
      withObjects: withObjects.values,
      withActions: withActions.values,
      confirmed: confirmed.values,
      withAccessTokens: withAccessTokens.values,
      withChannelInboxStates: withChannelInboxStates.values,
      withExternalParticipants: withExternalParticipants.values,
    },
    owners: ctx.refs.owners.slice(0, cap),
    heavyOwners: ctx.refs.owners.slice(0, heavyOwnerCount(ctx.profile, ctx.refs.owners.length)),
    searchTerms: {
      unique: uniqueTerms.values,
      common: topEntries(keywordMessageCounts, COMMON_TERM_LIMIT),
      prefix: prefixTerms,
      noMatch: NO_MATCH_TERMS.map((term) => ({ term, expected: 0 })),
    },
    externalEmailPrefixes: Array.from(externalEmailPrefixes).slice(0, cap),
  }
}
