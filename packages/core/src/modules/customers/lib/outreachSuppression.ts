import type { EntityManager } from '@mikro-orm/postgresql'
import { CHANNEL_EMAIL_READER, type ChannelEmailReader } from '@open-mercato/core/helpers/email/deliveryReaders'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { looksLikeEncryptedPayload, lookupHashCandidates } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  defaultOutboundDenialMessage,
  type OutboundPolicyDecision,
  type OutboundPolicyDecisionRef,
  type OutboundPolicyDefinition,
  type OutboundPolicyEvaluateInput,
  type OutboundPolicyObjectRef,
  type OutboundPolicyRecipientDecision,
} from '@open-mercato/shared/lib/communication/outbound-policy-contract'
import { CustomerDealPersonLink, CustomerEntity, CustomerInteraction, CustomerPersonProfile } from '../data/entities'
import { listGrantsForViewerOnPerson, listSharedChannelIds } from './conversationShares'
import { normalizedPlaintextFilter } from './findBlindIndexMatches'
import { normalizeAddresses } from './findPeopleByAddresses'
import { buildEmailVisibilityMikroFilter } from './visibilityFilter'

export const CRM_OUTREACH_POLICY_ID = 'customers.crm_outreach'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_HASH_SCAN_BATCH_SIZE = 200

type SuppressionHit = {
  personEntityId: string
  reasonCode: 'SUPPRESSED_GLOBAL' | 'SUPPRESSED_CHANNEL'
  updatedAt: string | null
}

function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim())
}

export function outreachDealId(objects: readonly OutboundPolicyObjectRef[] | undefined): string | null | undefined {
  const deals = objects?.filter((item) => item?.entityModule === 'customers' && item.entityType === 'deal')
  if (!deals?.length) return undefined
  return deals.length === 1 && isValidUuid(deals[0].entityId) ? deals[0].entityId : null
}

export async function findOpenOutreachParticipant(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  dealId: string,
  personId: string,
) {
  return findOneWithDecryption(em, CustomerDealPersonLink, {
    deal: { ...scope, id: dealId, deletedAt: null, status: { $in: ['open', 'in_progress'] }, closedAt: null, closureOutcome: null },
    person: { ...scope, id: personId, kind: 'person', deletedAt: null },
  }, { fields: ['id'], disableIdentityMap: true }, scope)
}

async function hasNewInboundEmail(
  em: EntityManager,
  channels: Pick<ChannelEmailReader, 'hasInboundEmail'>,
  scope: { tenantId: string; organizationId: string },
  personId: string,
  senderUserId: string,
  cutoff: Date,
) {
  const [sharedConversations, sharedChannelIds] = await Promise.all([
    listGrantsForViewerOnPerson(em, scope, senderUserId, personId),
    listSharedChannelIds(em, scope, senderUserId),
  ])
  const visibility = buildEmailVisibilityMikroFilter({
    currentUserId: senderUserId, userFeatures: undefined, sharedConversations, sharedChannelIds,
  })
  const batchSize = 100
  let cursor: string | undefined
  while (true) {
    // A reply imported late can have an older provider timestamp. Use the CRM link's creation time.
    const anchors = await findWithDecryption(em, CustomerInteraction, {
      ...scope, ...visibility, entity: personId, interactionType: 'email', deletedAt: null,
      externalMessageId: { $ne: null }, createdAt: { $gte: cutoff },
      ...(cursor ? { id: { $gt: cursor } } : {}),
    }, { fields: ['id', 'externalMessageId'], orderBy: { id: 'asc' }, limit: batchSize, disableIdentityMap: true }, scope)
    if (!anchors.length) return false
    const linkIds = anchors.flatMap((row) => row.externalMessageId ? [row.externalMessageId] : [])
    if (await channels.hasInboundEmail(scope, linkIds)) return true
    if (anchors.length < batchSize) return false
    cursor = anchors[anchors.length - 1].id
  }
}

function normalizeEmailAddress(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const [normalized] = normalizeAddresses([value])
  return normalized ?? null
}

type SuppressionProfileSlice = {
  id?: string
  entity?: CustomerEntity | string | null
  doNotContact?: boolean | null
  doNotEmail?: boolean | null
  updatedAt?: Date | null
}

function classifyProfileSuppression(
  profile: SuppressionProfileSlice,
  personEntityId: string,
  channel: string,
): SuppressionHit | null {
  if (profile.doNotContact === true) {
    return {
      personEntityId,
      reasonCode: 'SUPPRESSED_GLOBAL',
      updatedAt: profile.updatedAt instanceof Date ? profile.updatedAt.toISOString() : null,
    }
  }
  if (channel === 'email' && profile.doNotEmail === true) {
    return {
      personEntityId,
      reasonCode: 'SUPPRESSED_CHANNEL',
      updatedAt: profile.updatedAt instanceof Date ? profile.updatedAt.toISOString() : null,
    }
  }
  return null
}

function pickStricterHit(current: SuppressionHit | undefined, next: SuppressionHit): SuppressionHit {
  if (!current) return next
  if (current.reasonCode === 'SUPPRESSED_GLOBAL') return current
  if (next.reasonCode === 'SUPPRESSED_GLOBAL') return next
  return current
}

function extractEntityId(profile: SuppressionProfileSlice): string | null {
  const entity = profile.entity as CustomerEntity | string | null | undefined
  if (typeof entity === 'string') return entity
  if (entity && typeof entity === 'object' && typeof entity.id === 'string') return entity.id
  return null
}

function collectExplicitPersonIds(input: OutboundPolicyEvaluateInput): string[] {
  const ids = new Set<string>()
  const add = (value: unknown) => {
    if (isValidUuid(value)) ids.add(value.trim())
  }
  add(input.policyContext?.personId)
  if (Array.isArray(input.policyContext?.personIds)) {
    for (const id of input.policyContext.personIds) add(id)
  }
  if (Array.isArray(input.policyContext?.objects)) {
    for (const obj of input.policyContext.objects) {
      if (
        obj &&
        obj.entityModule === 'customers' &&
        (obj.entityType === 'person' || obj.entityType === 'customer_entity' || obj.entityType === 'customers:customer_entity')
      ) {
        add(obj.entityId)
      }
    }
  }
  if (Array.isArray(input.policyContext?.recipients)) {
    for (const recipient of input.policyContext.recipients) {
      add(recipient?.personId)
    }
  }
  for (const recipient of input.recipients) {
    add(recipient.personId)
  }
  return Array.from(ids)
}

/**
 * Find all suppressed CRM person profiles in `(tenantId, organizationId)` matching
 * any of the supplied normalized email addresses.
 *
 * Unlike `findPeopleByAddresses` (which keeps only one person per email), this
 * inspects every matching person in the scope so duplicate records cannot mask
 * a suppression flag. It queries both indexed (`primary_email_hash` / plaintext)
 * matches and any suppressed rows whose `primary_email_hash` is null (e.g.
 * no-pepper encrypted installations), and fails closed if any candidate email
 * cannot be decrypted.
 */
async function findSuppressedByEmails(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  channel: string,
  normalizedEmails: string[],
): Promise<{ hitsByEmail: Map<string, SuppressionHit>; unreadable: boolean }> {
  const hitsByEmail = new Map<string, SuppressionHit>()
  if (normalizedEmails.length === 0) return { hitsByEmail, unreadable: false }

  const emailSet = new Set(normalizedEmails)
  const hashes = Array.from(new Set(normalizedEmails.flatMap((email) => lookupHashCandidates(email))))

  const matchedEntities = await findWithDecryption(
    em,
    CustomerEntity,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      kind: 'person',
      $or: [
        normalizedPlaintextFilter('primary_email', normalizedEmails),
        ...(hashes.length > 0 ? [{ primaryEmailHash: { $in: hashes } }] : []),
      ],
    } as never,
    {
      fields: ['id', 'tenantId', 'organizationId', 'primaryEmail', 'primaryEmailHash'],
      disableIdentityMap: true,
    },
    scope,
  )

  const entityEmailMap = new Map<string, string>()
  let unreadable = false
  for (const entity of matchedEntities) {
    if (looksLikeEncryptedPayload(entity.primaryEmail)) {
      unreadable = true
      continue
    }
    const normalized = normalizeEmailAddress(entity.primaryEmail)
    if (normalized && emailSet.has(normalized)) {
      entityEmailMap.set(entity.id, normalized)
    }
  }

  if (entityEmailMap.size > 0) {
    const profiles = await em.find(
      CustomerPersonProfile,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        entity: { $in: Array.from(entityEmailMap.keys()) },
      },
      {
        fields: ['id', 'entity', 'doNotContact', 'doNotEmail', 'updatedAt'],
        disableIdentityMap: true,
      },
    )
    for (const profile of profiles) {
      const entityId = extractEntityId(profile)
      if (!entityId) continue
      const email = entityEmailMap.get(entityId)
      if (!email) continue
      const hit = classifyProfileSuppression(profile, entityId, channel)
      if (hit) {
        hitsByEmail.set(email, pickStricterHit(hitsByEmail.get(email), hit))
      }
    }
  }

  // Fallback for suppressed people stored without a blind-index hash (e.g. encryption
  // without lookup pepper or pre-backfill rows). Bounded strictly to suppressed rows
  // within this tenant+organization whose entity has primary_email_hash IS NULL.
  const suppressionFilter =
    channel === 'email'
      ? { $or: [{ doNotContact: true }, { doNotEmail: true }] }
      : { doNotContact: true }

  let lastProfileId: string | undefined
  while (true) {
    const suppressedProfiles = await em.find(
      CustomerPersonProfile,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        ...suppressionFilter,
        ...(lastProfileId ? { id: { $gt: lastProfileId } } : {}),
      } as never,
      {
        fields: ['id', 'entity', 'doNotContact', 'doNotEmail', 'updatedAt'],
        orderBy: { id: 'ASC' },
        limit: NO_HASH_SCAN_BATCH_SIZE,
        disableIdentityMap: true,
      },
    )
    if (suppressedProfiles.length === 0) break

    const candidateEntityIds: string[] = []
    const profileByEntityId = new Map<string, SuppressionProfileSlice>()
    for (const profile of suppressedProfiles) {
      lastProfileId = profile.id
      const entityId = extractEntityId(profile)
      if (!entityId || entityEmailMap.has(entityId)) continue
      candidateEntityIds.push(entityId)
      profileByEntityId.set(entityId, profile)
    }

    if (candidateEntityIds.length > 0) {
      const unhashedEntities = await findWithDecryption(
        em,
        CustomerEntity,
        {
          id: { $in: candidateEntityIds },
          tenantId: scope.tenantId,
          organizationId: scope.organizationId,
          kind: 'person',
          primaryEmail: { $ne: null },
          primaryEmailHash: null,
        } as never,
        {
          fields: ['id', 'tenantId', 'organizationId', 'primaryEmail'],
          disableIdentityMap: true,
        },
        scope,
      )
      for (const entity of unhashedEntities) {
        if (looksLikeEncryptedPayload(entity.primaryEmail)) {
          unreadable = true
          continue
        }
        const normalized = normalizeEmailAddress(entity.primaryEmail)
        if (!normalized || !emailSet.has(normalized)) continue
        const profile = profileByEntityId.get(entity.id)
        if (!profile) continue
        const hit = classifyProfileSuppression(profile, entity.id, channel)
        if (hit) {
          hitsByEmail.set(normalized, pickStricterHit(hitsByEmail.get(normalized), hit))
        }
      }
    }

    if (suppressedProfiles.length < NO_HASH_SCAN_BATCH_SIZE) break
  }

  return { hitsByEmail, unreadable }
}

function unavailablePolicy(evaluatedAt: string, decisionRefs: OutboundPolicyDecisionRef[] = []): OutboundPolicyDecision {
  return {
    allowed: false,
    reasonCode: 'POLICY_UNAVAILABLE',
    evaluatedAt,
    decisionRefs,
    deniedRecipients: [{ role: 'target', inputIndex: 0, reasonCode: 'POLICY_UNAVAILABLE' }],
    errorMessage: defaultOutboundDenialMessage('POLICY_UNAVAILABLE'),
  }
}

function unresolvedRecipient(evaluatedAt: string): OutboundPolicyDecision {
  return {
    allowed: false,
    reasonCode: 'RECIPIENT_UNRESOLVED',
    evaluatedAt,
    decisionRefs: [],
    deniedRecipients: [{ role: 'target', inputIndex: 0, reasonCode: 'RECIPIENT_UNRESOLVED' }],
    errorMessage: defaultOutboundDenialMessage('RECIPIENT_UNRESOLVED'),
  }
}

export async function evaluateCrmOutreachSuppression(
  input: OutboundPolicyEvaluateInput,
): Promise<OutboundPolicyDecision> {
  const evaluatedAt = new Date().toISOString()
  const channel = (input.channel ?? input.policyContext?.channel ?? 'email').trim().toLowerCase()
  const isExplicitlyRequired = Boolean(input.requiredPolicyIds?.includes(CRM_OUTREACH_POLICY_ID))

  if (!input.tenantId) return unresolvedRecipient(evaluatedAt)

  if (!input.organizationId) {
    if (isExplicitlyRequired) return unresolvedRecipient(evaluatedAt)
    return {
      allowed: true,
      reasonCode: 'ALLOWED',
      evaluatedAt,
      decisionRefs: [],
    }
  }

  let rootEm: EntityManager | undefined
  try {
    rootEm = input.container?.resolve<EntityManager>('em')
  } catch {
    rootEm = undefined
  }
  if (!rootEm || typeof rootEm.fork !== 'function' || !input.container) return unavailablePolicy(evaluatedAt)

  const em = rootEm.fork()
  const scope = { tenantId: input.tenantId, organizationId: input.organizationId }

  const dealId = isExplicitlyRequired ? outreachDealId(input.policyContext?.objects) : undefined
  const personId = input.policyContext?.personId
  if (dealId !== undefined && (!dealId || !isValidUuid(personId) || !await findOpenOutreachParticipant(em, scope, dealId, personId))) {
    return unresolvedRecipient(evaluatedAt)
  }

  const explicitPersonIds = collectExplicitPersonIds(input)
  const decisionRefsById = new Map<string, OutboundPolicyDecisionRef>()
  const deniedRecipients: OutboundPolicyRecipientDecision[] = []
  let globalSuppressed = false
  let channelSuppressed = false

  const recordHit = (
    hit: SuppressionHit,
    role: OutboundPolicyRecipientDecision['role'],
    inputIndex: number,
  ) => {
    if (hit.reasonCode === 'SUPPRESSED_GLOBAL') globalSuppressed = true
    else channelSuppressed = true
    decisionRefsById.set(hit.personEntityId, {
      policyId: CRM_OUTREACH_POLICY_ID,
      resourceKind: 'customers.person',
      resourceId: hit.personEntityId,
      updatedAt: hit.updatedAt,
    })
    deniedRecipients.push({
      role,
      inputIndex,
      reasonCode: hit.reasonCode,
    })
  }

  if (explicitPersonIds.length > 0) {
    const profiles = await em.find(
      CustomerPersonProfile,
      {
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
        entity: { $in: explicitPersonIds },
      },
      {
        fields: ['id', 'entity', 'doNotContact', 'doNotEmail', 'updatedAt'],
        disableIdentityMap: true,
      },
    )
    const hitByPersonId = new Map<string, SuppressionHit>()
    for (const profile of profiles) {
      const entityId = extractEntityId(profile)
      if (!entityId) continue
      const hit = classifyProfileSuppression(profile, entityId, channel)
      if (hit) hitByPersonId.set(entityId, hit)
    }

    explicitPersonIds.forEach((personId, idx) => {
      const hit = hitByPersonId.get(personId)
      if (hit) {
        recordHit(hit, 'target', idx)
      }
    })
  }

  const normalizedRecipientEmails: Array<{
    email: string
    role: OutboundPolicyRecipientDecision['role']
    inputIndex: number
  }> = []
  input.recipients.forEach((recipient, idx) => {
    const email = normalizeEmailAddress(recipient.destination)
    if (!email) return
    normalizedRecipientEmails.push({
      email,
      role: recipient.role,
      inputIndex: recipient.inputIndex ?? idx,
    })
  })

  if (normalizedRecipientEmails.length > 0) {
    const uniqueEmails = Array.from(new Set(normalizedRecipientEmails.map((entry) => entry.email)))
    const { hitsByEmail, unreadable } = await findSuppressedByEmails(em, scope, channel, uniqueEmails)

    for (const entry of normalizedRecipientEmails) {
      const hit = hitsByEmail.get(entry.email)
      if (hit) {
        recordHit(hit, entry.role, entry.inputIndex)
      }
    }

    if (unreadable && !globalSuppressed && !channelSuppressed) {
      return unavailablePolicy(evaluatedAt, Array.from(decisionRefsById.values()))
    }
  }

  if (globalSuppressed || channelSuppressed) {
    const reasonCode = globalSuppressed ? 'SUPPRESSED_GLOBAL' : 'SUPPRESSED_CHANNEL'
    return {
      allowed: false,
      reasonCode,
      evaluatedAt,
      decisionRefs: Array.from(decisionRefsById.values()),
      deniedRecipients,
      errorMessage: defaultOutboundDenialMessage(reasonCode),
    }
  }

  const since = isExplicitlyRequired ? input.policyContext?.stopOnReplySince : undefined
  if (since !== undefined) {
    if (!isValidUuid(personId) || !isValidUuid(input.senderUserId) || typeof since !== 'string') {
      return unresolvedRecipient(evaluatedAt)
    }
    const cutoff = new Date(since)
    if (!Number.isFinite(cutoff.getTime()) || cutoff.getTime() > Date.now()) return unresolvedRecipient(evaluatedAt)
    const channels = tryResolve<Pick<ChannelEmailReader, 'hasInboundEmail'>>(input.container, CHANNEL_EMAIL_READER)
    if (!channels) return unavailablePolicy(evaluatedAt)
    if (await hasNewInboundEmail(em, channels, scope, personId, input.senderUserId, cutoff)) return unresolvedRecipient(evaluatedAt)
  }

  return {
    allowed: true,
    reasonCode: 'ALLOWED',
    evaluatedAt,
    decisionRefs: Array.from(decisionRefsById.values()),
  }
}

export const crmOutreachOutboundPolicy: OutboundPolicyDefinition = {
  id: CRM_OUTREACH_POLICY_ID,
  evaluate: evaluateCrmOutreachSuppression,
}
