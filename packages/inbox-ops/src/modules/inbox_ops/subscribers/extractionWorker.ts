import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { FlushMode, raw, type EntityClass } from '@mikro-orm/core'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  InboxEmail,
  InboxEmailAttachment,
  InboxProposal,
  InboxProposalAction,
  InboxDiscrepancy,
  InboxSettings,
} from '../data/entities'
import type { ExtractedParticipant, InboxDiscrepancyType, InboxProposalActionSourceRef } from '../data/entities'
import type { ExtractionOutput } from '../data/validators'
import { boundedExtractionSchema } from '../lib/extractionLimits'
import { matchContacts } from '../lib/contactMatcher'
import {
  buildExtractionSystemPrompt,
  composeExtractionUserPrompt,
  hasVisiblePromptText,
  type ExtractionPromptAttachment,
} from '../lib/extractionPrompt'
import { reportInboundAttachmentError } from '../lib/inboundAttachments'
import { INBOUND_ATTACHMENTS_CONFIG_DEFAULTS, readInboundAttachmentsConfig } from '../lib/inboundAttachmentsConfig'
import { normalizeSourceRefs, type CitableAttachmentPart } from '../lib/sourceRefs'
import { REQUIRED_FEATURES_MAP } from '../lib/constants'
import { fetchCatalogProductsForExtraction } from '../lib/catalogLookup'
import { findCatalogCandidates, normalized } from '../lib/productMatching'
import { productProposals, orderLines } from '../lib/productProposals'
import { detectDuplicateOrders, enrichmentIssues } from '../lib/revalidateOrder'
import { createOrderEnricher } from '../lib/payloadEnrichment'
import { validatePrices, type CatalogPricingServiceLike } from '../lib/priceValidator'
import { extractParticipantsFromThread } from '../lib/emailParser'
import { runExtractionWithConfiguredProvider } from '../lib/llmProvider'
import { safeParsePayloadJson } from '../lib/validation'
import { htmlToPlainText } from '../lib/htmlToPlainText'
import { MAX_INBOX_OPS_HTML_PARSE_INPUT } from '../lib/emailParser'
import { runWithCacheTenant } from '@open-mercato/cache'
import { emitInboxOpsEvent } from '../events'
import { createMessageRecordForEmail } from '../lib/messagesIntegration'
import { resolveCache, invalidateCountsCache } from '../lib/cache'
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('inbox_ops').child({ component: 'extraction-worker' })

const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000000'

export const metadata = {
  event: 'inbox_ops.email.received',
  persistent: true,
  id: 'inbox_ops:extraction-worker',
}

interface EmailReceivedPayload {
  emailId: string
  tenantId: string
  organizationId: string
  forwardedByAddress: string
  subject: string
  /** Stored attachment parts, when the ingest worker emitted the event. */
  attachmentCount?: number
}

interface ResolverContext {
  resolve: <T = unknown>(name: string) => T
}

interface ExtractionEntityClasses {
  customerEntity?: EntityClass<{ id: string; kind: string; displayName: string; primaryEmail?: string | null }>
  catalogProduct?: EntityClass<{ id: string; title: string; sku?: string | null; tenantId?: string; organizationId?: string; deletedAt?: Date | null }>
  catalogProductPrice?: EntityClass<{ product?: unknown; unitPriceNet?: string | null; unitPriceGross?: string | null; currencyCode?: string | null; tenantId?: string; organizationId?: string; deletedAt?: Date | null; createdAt?: Date }>
  salesOrder?: EntityClass<{ id: string; orderNumber: string; customerReference?: string | null; tenantId: string; organizationId: string; deletedAt?: Date | null }>
  salesChannel?: EntityClass<{ id: string; name: string; tenantId?: string; organizationId?: string; deletedAt?: Date | null }>
  customerAddress?: EntityClass<{ id: string; isPrimary: boolean; tenantId?: string; organizationId?: string; entity?: { id: string } | string; createdAt?: Date }>
}

interface DiscrepancyInput {
  actionIndex?: number
  type: InboxDiscrepancyType
  severity: 'warning' | 'error'
  description: string
  expectedValue?: string | null
  foundValue?: string | null
}

function tryResolve<T>(ctx: ResolverContext, name: string): T | undefined {
  try {
    return ctx.resolve<T>(name)
  } catch {
    logger.debug('Optional dependency not available', { name })
    return undefined
  }
}

function resolveEntityClasses(ctx: ResolverContext): ExtractionEntityClasses {
  return {
    customerEntity: tryResolve(ctx, 'CustomerEntity'),
    catalogProduct: tryResolve(ctx, 'CatalogProduct'),
    catalogProductPrice: tryResolve(ctx, 'CatalogProductPrice'),
    salesOrder: tryResolve(ctx, 'SalesOrder'),
    salesChannel: tryResolve(ctx, 'SalesChannel'),
    customerAddress: tryResolve(ctx, 'CustomerAddress'),
  }
}

function createDiscrepancy(
  em: EntityManager,
  proposalId: string,
  allActions: ({ id: string } | undefined)[],
  input: DiscrepancyInput,
  scope: { organizationId: string; tenantId: string },
) {
  return em.create(InboxDiscrepancy, {
    proposalId,
    actionId: input.actionIndex !== undefined
      ? allActions[input.actionIndex]?.id ?? null
      : null,
    type: input.type,
    severity: input.severity,
    description: input.description,
    expectedValue: input.expectedValue || null,
    foundValue: input.foundValue || null,
    resolved: false,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
  })
}

class ExtractionClaimLost extends Error {}

export default async function handle(payload: EmailReceivedPayload, ctx: ResolverContext) {
  // Stage all proposal writes until the owner is rechecked at publication.
  const em = (ctx.resolve('em') as EntityManager).fork({ flushMode: FlushMode.COMMIT })
  const entityClasses = resolveEntityClasses(ctx)
  const scope = { tenantId: payload.tenantId, organizationId: payload.organizationId }
  const target = { ...scope, id: payload.emailId, deletedAt: null, isActive: true }
  const owner = randomUUID()
  const claimed = await em.nativeUpdate(InboxEmail, { ...target, status: 'received' }, {
    status: 'processing',
    updatedAt: new Date(),
    metadata: raw(`coalesce("metadata", '{}'::jsonb) || jsonb_build_object('extractionOwner', ?::text)`, [owner]),
  })
  if (claimed === 0) return

  const owned = () => ({
    ...target, status: 'processing' as const, [raw(`("metadata"->>'extractionOwner')`)]: owner,
  })
  const publish = (manager: EntityManager) => withAtomicFlush(manager, [async () => {
    // This conditional UPDATE locks the email through the proposal flush.
    // A deleted email or an expired owner cannot publish staged changes.
    const released = await manager.nativeUpdate(InboxEmail, owned(), {
      metadata: raw(`"metadata" - 'extractionOwner'`),
    })
    if (!released) throw new ExtractionClaimLost()
  }], { transaction: true })

  let email: InboxEmail | null
  try {
    email = await findOneWithDecryption(em, InboxEmail, owned(), undefined, scope)
  } catch (error) {
    await em.fork().nativeUpdate(InboxEmail, owned(), {
      status: 'received', updatedAt: new Date(), metadata: raw(`"metadata" - 'extractionOwner'`),
    })
    throw error
  }
  if (!email) {
    logger.error('Email not found', { emailId: payload.emailId })
    return
  }

  try {
    // Load tenant settings for working language
    const settings = await findOneWithDecryption(em, InboxSettings, { organizationId: scope.organizationId, tenantId: scope.tenantId, deletedAt: null }, undefined, scope)
    const workingLanguage = settings?.workingLanguage || 'en'

    // Step 1: Build full text for LLM extraction.
    // Use rawText (or derive from rawHtml) instead of cleanedText because
    // cleanedText strips quoted replies — which contain the actual order content
    // in forwarded email threads.
    const fullText = buildFullTextForExtraction(email)
    // Step 1b: Attachment ledger (emails with attachmentsStatus null have no parts and skip the query).
    const attachments = email.attachmentsStatus != null
      ? await loadExtractionAttachments(em, email.id, scope)
      : []
    const storedParts: CitableAttachmentPart[] = attachments
      .filter((row) => row.status === 'stored' && row.attachmentId)
      .map((row) => ({ attachmentId: row.attachmentId as string, fileName: row.fileName }))

    // The user prompt: the builder cuts the body and neutralizes it within this budget.
    // A malformed value falls back to the default instead of lifting the limit.
    const parsedMaxTextSize = parseInt(process.env.INBOX_OPS_MAX_TEXT_SIZE || '204800', 10)
    const maxTextSize = Number.isFinite(parsedMaxTextSize) && parsedMaxTextSize > 0 ? parsedMaxTextSize : 204800
    const attachmentBudget = attachments.length > 0 ? resolveAttachmentTextBudget() : null
    const userPromptBuild = attachmentBudget
      ? composeExtractionUserPrompt(fullText, {
          maxBodyChars: maxTextSize,
          attachments,
          maxAttachmentTextChars: attachmentBudget.maxTextChars,
          maxAttachmentTextCharsPerFile: attachmentBudget.maxTextCharsPerFile,
        })
      : composeExtractionUserPrompt(fullText, { maxBodyChars: maxTextSize })
    const userPrompt = userPromptBuild.prompt

    // No content for the model: an empty body and no attachment text in the prompt — none stored,
    // only invisible characters (the builder drops them), or every block past the text budget.
    if (!hasVisiblePromptText(fullText) && !userPromptBuild.attachmentTextEmitted) {
      if (storedParts.length > 0) {
        // Only files without text (images, scans, archives) or past the text budget: a person handles it from the log page.
        email.status = 'needs_review'
        email.processingError = 'No text content found in email or its attachments'
      } else {
        email.status = 'failed'
        email.processingError = 'No text content found in email'
      }
      await publish(em)
      return
    }

    // Step 2: Match contacts from thread participants
    const threadParticipants = extractParticipantsFromThread(email)
    const matcherDeps = entityClasses.customerEntity ? { customerEntityClass: entityClasses.customerEntity } : undefined
    const contactCache = {}
    const contactMatches = await matchContacts(em, threadParticipants, scope, matcherDeps, contactCache)

    // Step 2b: Fetch catalog products for LLM context
    const catalogProducts = await fetchCatalogProductsForExtraction(em, scope,
      entityClasses.catalogProduct && entityClasses.catalogProductPrice
        ? { catalogProductClass: entityClasses.catalogProduct, catalogProductPriceClass: entityClasses.catalogProductPrice }
        : undefined,
    )

    // Step 3: Call LLM for extraction
    const systemPrompt = await buildExtractionSystemPrompt(contactMatches.filter((m) => !m.nameOnly), catalogProducts, undefined, workingLanguage)

    let extractionResult: ExtractionOutput
    let tokensUsed = 0
    let modelUsed = ''

    try {
      const timeoutMsRaw = Number.parseInt(process.env.INBOX_OPS_LLM_TIMEOUT_MS || '90000', 10)
      const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : 90000
      const extraction = await runExtractionWithConfiguredProvider({
        systemPrompt,
        userPrompt,
        modelOverride: process.env.INBOX_OPS_LLM_MODEL,
        timeoutMs,
      })
      extractionResult = boundedExtractionSchema.parse(extraction.object)
      tokensUsed = extraction.totalTokens
      modelUsed = extraction.modelWithProvider
    } catch (llmError) {
      email.status = 'failed'
      reportTelemetryError(llmError, { module: 'inbox_ops', code: 'inbox_ops.llm_extraction_failed' })
      email.processingError = 'LLM extraction failed'
      await publish(em)

      try {
        await emitInboxOpsEvent('inbox_ops.email.failed', {
          emailId: email.id,
          tenantId: email.tenantId,
          organizationId: email.organizationId,
          error: email.processingError,
        }, organizationEventScope(email))
      } catch (eventError) {
        reportTelemetryError(eventError, { module: 'inbox_ops', code: 'inbox_ops.event_publish_failed' })
        logger.error('Failed to emit email.failed event', { err: eventError })
      }

      return
    }

    const confidenceThresholdRaw = Number.parseFloat(process.env.INBOX_OPS_CONFIDENCE_THRESHOLD || '0.5')
    const confidenceThreshold = Number.isFinite(confidenceThresholdRaw)
      ? Math.min(Math.max(confidenceThresholdRaw, 0), 1)
      : 0.5
    const requiresReview = extractionResult.confidence < confidenceThreshold

    // Step 3b: Field provenance. Refs citing ids that are not stored parts of this email are dropped.
    const sourceRefsByAction = new WeakMap<object, InboxProposalActionSourceRef[]>()
    for (const action of extractionResult.proposedActions) {
      const refs = normalizeSourceRefs(action.sourceRefs, storedParts)
      if (refs.length > 0) sourceRefsByAction.set(action, refs)
    }

    // Normalize once and keep the original action object as the source key.
    const sources = extractionResult.proposedActions
    const orderActions = sources.flatMap((source, index) => {
      if (source.actionType !== 'create_order' && source.actionType !== 'create_quote') return []
      const payload = safeParsePayloadJson(source.payloadJson)
      normalizeOrderPayloadFields(payload)
      return [{ source, actionType: source.actionType, index, payload, conflicts: new Map<number, string[]>() }]
    })
    const modelProducts = sources.filter((action) => action.actionType === 'create_product')
    const candidates = await findCatalogCandidates(em, scope, [
      ...orderActions.flatMap(({ payload }) => orderLines(payload)),
      ...modelProducts.map((action) => {
        const { title, sku } = safeParsePayloadJson(action.payloadJson)
        return { productName: title, sku }
      }),
    ], ctx)
    const catalog = new Map(catalogProducts.map((product) => [product.id, product]))
    for (const product of candidates) catalog.set(product.variantId ?? product.id, product)

    // The buyer may only appear in the order (forwarded or pasted text).
    const knownEmails = new Set(contactMatches.map((m) => normalized(m.participant.email)))
    const missingContacts = [
      ...extractionResult.participants,
      ...orderActions.map(({ payload }) => ({
        name: typeof payload.customerName === 'string' ? payload.customerName : '',
        email: normalized(payload.customerEmail),
        role: 'buyer',
      })),
    ].filter(({ email }) => {
      const key = normalized(email)
      if (!key || knownEmails.has(key)) return false
      knownEmails.add(key)
      return true
    })
    if (missingContacts.length) {
      contactMatches.push(...await matchContacts(em, missingContacts, scope, matcherDeps, contactCache))
    }
    const verifiedContacts = contactMatches
      .filter((m) => !m.ambiguous)
      .map((m) => m.nameOnly ? { ...m, match: null } : m)
    const enrichedParticipants: ExtractedParticipant[] = extractionResult.participants.map((p) => {
      const match = verifiedContacts.find((m) => normalized(m.participant.email) === normalized(p.email))
      return {
        ...p,
        matchedContactId: match?.match?.contactId || null,
        matchedContactType: match?.match?.contactType || null,
        matchConfidence: match?.match?.confidence,
      }
    })

    const possiblyIncomplete = extractionResult.possiblyIncomplete || detectPartialForward(email)
    const forwarded = email.toAddress === 'text-extract' || /^(FW|Fwd):/i.test(email.subject || '')
      || email.threadMessages?.some((message) => message.isForwarded)
    const enrichmentDiscrepancies: DiscrepancyInput[] = []
    const catalogCandidates = [...catalog.values()]
    const prepared = new Map<object, Record<string, unknown>>()
    const enrich = createOrderEnricher({
      em, scope, contactMatches, catalogProducts: catalogCandidates,
      senderEmail: forwarded ? '' : email.forwardedByAddress,
      salesChannelClass: entityClasses.salesChannel,
      customerAddressClass: entityClasses.customerAddress,
    })
    for (const order of orderActions) {
      const { payload, warnings, conflicts } = await enrich(order.payload)
      order.payload = payload
      order.conflicts = conflicts
      prepared.set(order.source, payload)
      enrichmentDiscrepancies.push(...enrichmentIssues(warnings, order.index))
    }

    const catalogPricingService = tryResolve<CatalogPricingServiceLike>(ctx, 'catalogPricingService')
    const priceDiscrepancies = await validatePrices(em, orderActions, scope,
      entityClasses.catalogProductPrice && catalogPricingService
        ? { catalogProductPriceClass: entityClasses.catalogProductPrice, catalogPricingService }
        : undefined,
    )
    const duplicateOrderDiscrepancies = await detectDuplicateOrders(em, orderActions, scope, entityClasses.salesOrder)

    const participantEmailMap = buildParticipantEmailMap(contactMatches, extractionResult.participants)
    enrichCreateContactEmails(sources, participantEmailMap)
    enrichDraftReplyTargets(extractionResult.draftReplies, participantEmailMap)
    const { products, aliases, discrepancies: productDiscrepancies } =
      productProposals(sources, orderActions, catalogCandidates)

    // Step 7: Create proposal + actions + discrepancies atomically
    const proposalId = randomUUID()
    const proposal = em.create(InboxProposal, {
      id: proposalId,
      inboxEmailId: email.id,
      summary: extractionResult.summary,
      category: extractionResult.category || null,
      participants: enrichedParticipants,
      confidence: String(extractionResult.confidence.toFixed(2)),
      detectedLanguage: extractionResult.detectedLanguage || email.detectedLanguage,
      status: 'pending',
      possiblyIncomplete,
      llmModel: modelUsed,
      llmTokensUsed: tokensUsed,
      workingLanguage,
      organizationId: email.organizationId,
      tenantId: email.tenantId,
    })
    em.persist(proposal)

    // Step 6d: Auto-generate create_contact actions for unmatched participants (from headers)
    const autoContactActions = buildContactActionsForUnmatchedParticipants(
      verifiedContacts,
      extractionResult.proposedActions,
      email.toAddress,
      email.forwardedByAddress,
    )

    // Step 6d-2: Also generate create_contact for LLM-discovered unmatched participants
    const llmContactActions = buildContactActionsForUnmatchedLlmParticipants(
      enrichedParticipants,
      contactMatches,
      extractionResult.proposedActions,
      autoContactActions,
      email.toAddress,
    )
    autoContactActions.push(...llmContactActions)

    // Step 6e: Auto-generate link_contact actions for matched participants
    const autoLinkActions = buildLinkContactActionsForMatchedParticipants(
      verifiedContacts,
      extractionResult.proposedActions,
      email.toAddress,
    )

    // Keep an explicit company ahead of its people so they can link to its
    // approved ID. A redundant name-only company can be created with the person.
    const combinedProposedActions = deduplicateCompanyActions([
      ...autoContactActions, ...autoLinkActions, ...products, ...sources.filter((action) => action.actionType !== 'create_product'),
    ])

    // Create actions — contact & product creation actions go first so they're executed before orders
    const allActions = [
      ...combinedProposedActions.map((action, index) => {
        const parsedPayload = prepared.get(action) ?? safeParsePayloadJson(action.payloadJson)
        return em.create(InboxProposalAction, {
          id: randomUUID(),
          proposalId: proposalId,
          sortOrder: index,
          actionType: action.actionType,
          description: action.description,
          payload: parsedPayload,
          sourceRefs: sourceRefsByAction.get(action) ?? null,
          status: 'pending',
          confidence: String(action.confidence.toFixed(2)),
          requiredFeature: action.requiredFeature || REQUIRED_FEATURES_MAP[action.actionType] || null,
          organizationId: email.organizationId,
          tenantId: email.tenantId,
        })
      }),
      ...extractionResult.draftReplies.map((reply, index) =>
        em.create(InboxProposalAction, {
          id: randomUUID(),
          proposalId: proposalId,
          sortOrder: combinedProposedActions.length + index,
          actionType: 'draft_reply',
          description: 'inbox_ops.action.desc.draft_reply',
          payload: {
            to: reply.to,
            toName: reply.toName,
            subject: reply.subject,
            body: reply.body,
            context: reply.context,
            replyTo: email.replyTo,
            inReplyToMessageId: email.messageId,
            references: email.emailReferences,
          },
          status: 'pending',
          confidence: String(extractionResult.confidence.toFixed(2)),
          requiredFeature: 'inbox_ops.replies.send',
          organizationId: email.organizationId,
          tenantId: email.tenantId,
        }),
      ),
    ]
    allActions.forEach((a) => em.persist(a))

    const persisted = new Map(combinedProposedActions.map((source, i) => [source, allActions[i]]))
    const bySource = sources.map((source) => persisted.get(aliases.get(source) ?? source))
    // Product checks for order lines are authoritative only after the scoped
    // catalog lookup. A model miss can simply mean the product was not sampled.
    const modelIssues = extractionResult.discrepancies.filter((issue) =>
      issue.type !== 'product_not_found' || !orderActions.some(({ index }) => index === issue.actionIndex),
    )
    const allDiscrepancies = [
      ...modelIssues,
      ...priceDiscrepancies,
      ...duplicateOrderDiscrepancies,
      ...productDiscrepancies,
      ...enrichmentDiscrepancies,
    ].map((input) => createDiscrepancy(em, proposalId, bySource, input, scope))

    // Flag unmatched contacts as discrepancies (from header-based matches + LLM-discovered participants)
    const contactDiscrepancyEmails = new Set<string>()
    for (const match of verifiedContacts) {
      if (!match.match && match.participant.email) {
        const emailLower = normalized(match.participant.email)
        contactDiscrepancyEmails.add(emailLower)
        allDiscrepancies.push(
          createDiscrepancy(em, proposalId, allActions, {
            type: 'unknown_contact',
            severity: 'warning',
            description: 'inbox_ops.discrepancy.desc.no_matching_contact',
            foundValue: emailLower,
          }, scope),
        )
      }
    }
    for (const participant of enrichedParticipants) {
      if (participant.matchedContactId) continue
      const emailLower = normalized(participant.email)
      if (!emailLower || contactDiscrepancyEmails.has(emailLower)) continue
      contactDiscrepancyEmails.add(emailLower)
      allDiscrepancies.push(
        createDiscrepancy(em, proposalId, allActions, {
          type: 'unknown_contact',
          severity: 'warning',
          description: 'inbox_ops.discrepancy.desc.no_matching_contact',
          foundValue: emailLower,
        }, scope),
      )
    }

    // Flag draft_reply actions that target unmatched contacts (blocks accept)
    const matchedEmails = new Set(
      verifiedContacts
        .filter((m) => m.match?.contactId)
        .map((m) => m.participant.email.toLowerCase()),
    )
    for (const [actionIndex, action] of allActions.entries()) {
      if (action.actionType !== 'draft_reply') continue
      const payload = action.payload as Record<string, unknown> | null
      const toEmail = typeof payload?.to === 'string' ? payload.to.trim().toLowerCase() : ''
      if (toEmail && !matchedEmails.has(toEmail)) {
        allDiscrepancies.push(
          createDiscrepancy(em, proposalId, allActions, {
            actionIndex,
            type: 'unknown_contact',
            severity: 'error',
            description: 'inbox_ops.discrepancy.desc.draft_reply_no_contact',
            foundValue: toEmail,
          }, scope),
        )
      }
    }

    allDiscrepancies.forEach((d) => em.persist(d))

    // Step 8: Update email status
    email.status = requiresReview ? 'needs_review' : 'processed'
    email.detectedLanguage = extractionResult.detectedLanguage || email.detectedLanguage

    await publish(em)

    // Step 8b: Invalidate counts cache (new proposal affects counts)
    try {
      const cache = resolveCache(ctx)
      await runWithCacheTenant(email.tenantId, () => invalidateCountsCache(cache, email.tenantId))
    } catch (cacheErr) {
      reportTelemetryError(cacheErr, { module: 'inbox_ops', code: 'inbox_ops.cache_invalidation_failed' })
      logger.warn('Cache invalidation failed (non-fatal)', { err: cacheErr })
    }

    // Step 8c: Register email as a message record (graceful degradation)
    try {
      await createMessageRecordForEmail(
        {
          id: email.id,
          subject: email.subject,
          cleanedText: email.cleanedText,
          rawText: email.rawText,
          forwardedByAddress: email.forwardedByAddress,
          forwardedByName: email.forwardedByName,
          status: email.status,
        },
        {
          container: (ctx as typeof ctx & { container?: typeof ctx }).container ?? ctx,
          scope: {
            tenantId: email.tenantId,
            organizationId: email.organizationId,
            userId: SYSTEM_USER_ID,
          },
        },
      )
    } catch (msgErr) {
      reportTelemetryError(msgErr, { module: 'inbox_ops', code: 'inbox_ops.message_record_failed' })
      logger.error('Messages integration failed (non-fatal)', { err: msgErr })
    }

    // Step 9: Emit events
    try {
      await emitInboxOpsEvent('inbox_ops.email.processed', {
        emailId: email.id,
        tenantId: email.tenantId,
        organizationId: email.organizationId,
      }, organizationEventScope(email))

      await emitInboxOpsEvent('inbox_ops.proposal.created', {
        proposalId: proposal.id,
        emailId: email.id,
        tenantId: email.tenantId,
        organizationId: email.organizationId,
        actionCount: allActions.length,
        discrepancyCount: allDiscrepancies.length,
        confidence: proposal.confidence,
        summary: proposal.summary,
      }, organizationEventScope(email))
    } catch (eventError) {
      reportTelemetryError(eventError, { module: 'inbox_ops', code: 'inbox_ops.event_publish_failed' })
      logger.error('Failed to emit events', { err: eventError })
    }
  } catch (err) {
    if (err instanceof ExtractionClaimLost) return
    // Never flush staged proposal fragments while recording a failure.
    const recovery = em.fork()
    const failed = await findOneWithDecryption(recovery, InboxEmail, owned(), undefined, scope)
    if (!failed) return
    failed.status = 'failed'
    reportTelemetryError(err, { module: 'inbox_ops', code: 'inbox_ops.extraction_failed' })
    failed.processingError = 'Extraction failed'
    await publish(recovery)

    try {
      await emitInboxOpsEvent('inbox_ops.email.failed', {
        emailId: email.id,
        tenantId: email.tenantId,
        organizationId: email.organizationId,
        error: failed.processingError,
      }, organizationEventScope(email))
    } catch (eventError) {
      reportTelemetryError(eventError, { module: 'inbox_ops', code: 'inbox_ops.event_publish_failed' })
      logger.error('Failed to emit email.failed event', { err: eventError })
    }

    logger.error('Extraction failed', { err })
  }
}

async function loadExtractionAttachments(
  em: EntityManager,
  emailId: string,
  scope: { tenantId: string; organizationId: string },
): Promise<ExtractionPromptAttachment[]> {
  const rows = await findWithDecryption(
    em,
    InboxEmailAttachment,
    {
      inboxEmailId: emailId,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      deletedAt: null,
      // Released parts are gone and decorative ones are not listed; `reason` is nullable.
      status: { $ne: 'released' },
      $or: [{ reason: null }, { reason: { $ne: 'inline_decoration' } }],
    },
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    scope,
  )
  return rows
    .map((row) => ({
      attachmentId: row.attachmentId ?? null,
      fileName: row.fileName ?? null,
      mimeType: row.mimeType ?? row.declaredMimeType ?? null,
      status: row.status,
      reason: row.reason ?? null,
      extractedText: row.extractedText ?? null,
    }))
}

function resolveAttachmentTextBudget(): { maxTextChars: number; maxTextCharsPerFile: number } {
  try {
    const config = readInboundAttachmentsConfig()
    return { maxTextChars: config.maxTextChars, maxTextCharsPerFile: config.maxTextCharsPerFile }
  } catch (err) {
    // An invalid ingest setting (e.g. the lease) must not fail extraction of mail already ingested.
    logger.warn('Invalid inbound attachment configuration; using default prompt budgets', { err })
    reportInboundAttachmentError(err, 'inbox_ops.attachment_config_invalid', { step: 'extraction_budget' })
    return {
      maxTextChars: INBOUND_ATTACHMENTS_CONFIG_DEFAULTS.maxTextChars,
      maxTextCharsPerFile: INBOUND_ATTACHMENTS_CONFIG_DEFAULTS.maxTextCharsPerFile,
    }
  }
}

function normalizeOrderPayloadFields(payload: Record<string, unknown>): void {
  const lineItems = Array.isArray(payload.lineItems)
    ? (payload.lineItems as Record<string, unknown>[])
    : []
  for (const item of lineItems) {
    if (!item.productName && typeof item.description === 'string') {
      item.productName = item.description
    }
  }
}

function buildContactActionsForUnmatchedParticipants(
  contactMatches: { participant: { name: string; email: string }; match?: { contactId: string } | null }[],
  existingActions: { actionType: string; payloadJson: string }[],
  inboxAddress: string,
  forwardedByAddress?: string,
): { actionType: 'create_contact'; description: string; confidence: number; requiredFeature: string; payloadJson: string }[] {
  const alreadyProposed = new Set(
    existingActions
      .filter((a) => a.actionType === 'create_contact')
      .map((a) => {
        const p = safeParsePayloadJson(a.payloadJson)
        return typeof p.email === 'string' ? p.email.toLowerCase() : ''
      })
      .filter(Boolean),
  )

  const inboxLower = (inboxAddress || '').toLowerCase()
  const forwardedByLower = (forwardedByAddress || '').toLowerCase()
  const systemPatterns = ['noreply', 'no-reply', 'donotreply', 'mailer-daemon', 'postmaster']

  return contactMatches
    .filter((m) => {
      if (m.match?.contactId) return false
      const emailLower = m.participant.email.toLowerCase()
      if (!emailLower || !emailLower.includes('@')) return false
      if (alreadyProposed.has(emailLower)) return false
      if (emailLower === inboxLower) return false
      if (forwardedByLower && emailLower === forwardedByLower) return false
      return !systemPatterns.some((p) => emailLower.includes(p))
    })
    .map((m) => ({
      actionType: 'create_contact' as const,
      description: 'inbox_ops.action.desc.create_contact',
      confidence: 0.9,
      requiredFeature: REQUIRED_FEATURES_MAP.create_contact,
      payloadJson: JSON.stringify({
        type: 'person',
        name: m.participant.name,
        email: m.participant.email,
        source: 'inbox_ops',
      }),
    }))
}

function buildLinkContactActionsForMatchedParticipants(
  contactMatches: { participant: { name: string; email: string }; match?: { contactId: string; contactType?: string; contactName?: string } | null }[],
  existingActions: { actionType: string; payloadJson: string }[],
  inboxAddress: string,
): { actionType: 'link_contact'; description: string; confidence: number; requiredFeature: string; payloadJson: string }[] {
  const alreadyProposed = new Set(
    existingActions
      .filter((a) => a.actionType === 'link_contact')
      .map((a) => {
        const p = safeParsePayloadJson(a.payloadJson)
        const email = typeof p.emailAddress === 'string' ? p.emailAddress : (typeof p.email === 'string' ? p.email : '')
        return email.toLowerCase()
      })
      .filter(Boolean),
  )

  const inboxLower = (inboxAddress || '').toLowerCase()
  const systemPatterns = ['noreply', 'no-reply', 'donotreply', 'mailer-daemon', 'postmaster']

  return contactMatches
    .filter((m) => {
      if (!m.match?.contactId) return false
      const emailLower = m.participant.email.toLowerCase()
      if (alreadyProposed.has(emailLower)) return false
      if (emailLower === inboxLower) return false
      return !systemPatterns.some((p) => emailLower.includes(p))
    })
    .map((m) => ({
      actionType: 'link_contact' as const,
      description: 'inbox_ops.action.desc.link_contact',
      confidence: 0.95,
      requiredFeature: REQUIRED_FEATURES_MAP.link_contact,
      payloadJson: JSON.stringify({
        emailAddress: m.participant.email,
        contactId: m.match!.contactId,
        contactType: m.match!.contactType || 'person',
        contactName: m.match!.contactName?.trim() || m.participant.name.trim() || m.participant.email,
      }),
    }))
}

function buildContactActionsForUnmatchedLlmParticipants(
  enrichedParticipants: { name: string; email: string; matchedContactId?: string | null }[],
  contactMatches: { participant: { email: string } }[],
  existingActions: { actionType: string; payloadJson: string }[],
  alreadyAutoCreated: { payloadJson: string }[],
  inboxAddress: string,
): { actionType: 'create_contact'; description: string; confidence: number; requiredFeature: string; payloadJson: string }[] {
  const headerEmails = new Set(
    contactMatches.map((m) => m.participant.email.toLowerCase()),
  )

  const alreadyProposed = new Set([
    ...existingActions
      .filter((a) => a.actionType === 'create_contact')
      .map((a) => {
        const p = safeParsePayloadJson(a.payloadJson)
        return typeof p.email === 'string' ? p.email.toLowerCase() : ''
      })
      .filter(Boolean),
    ...alreadyAutoCreated
      .map((a) => {
        const p = safeParsePayloadJson(a.payloadJson)
        return typeof p.email === 'string' ? p.email.toLowerCase() : ''
      })
      .filter(Boolean),
  ])

  const inboxLower = (inboxAddress || '').toLowerCase()
  const systemPatterns = ['noreply', 'no-reply', 'donotreply', 'mailer-daemon', 'postmaster']

  return enrichedParticipants
    .filter((p) => {
      if (p.matchedContactId) return false
      const emailLower = (p.email || '').toLowerCase()
      if (!emailLower) return false
      if (headerEmails.has(emailLower)) return false
      if (alreadyProposed.has(emailLower)) return false
      if (emailLower === inboxLower) return false
      return !systemPatterns.some((pat) => emailLower.includes(pat))
    })
    .map((p) => ({
      actionType: 'create_contact' as const,
      description: 'inbox_ops.action.desc.create_contact',
      confidence: 0.85,
      requiredFeature: REQUIRED_FEATURES_MAP.create_contact,
      payloadJson: JSON.stringify({
        type: 'person',
        name: p.name,
        email: p.email,
        source: 'inbox_ops',
      }),
    }))
}


function detectPartialForward(email: InboxEmail): boolean {
  const subject = email.subject || ''
  const hasReOrFw = /^(RE|FW|Fwd):/i.test(subject)
  const messageCount = email.threadMessages?.length || 0
  return hasReOrFw && messageCount < 2
}

function buildParticipantEmailMap(
  contactMatches: { participant: { name: string; email: string } }[],
  llmParticipants: { name: string; email: string }[],
): Map<string, string> {
  const nameToEmail = new Map<string, string>()
  // Header-based participants are the most reliable source
  for (const m of contactMatches) {
    if (m.participant.name && m.participant.email) {
      nameToEmail.set(m.participant.name.trim().toLowerCase(), m.participant.email.trim().toLowerCase())
    }
  }
  // LLM-extracted participants as fallback (don't overwrite header-based)
  for (const p of llmParticipants) {
    if (p.name && p.email) {
      const key = p.name.trim().toLowerCase()
      if (!nameToEmail.has(key)) {
        nameToEmail.set(key, p.email.trim().toLowerCase())
      }
    }
  }
  return nameToEmail
}

function enrichCreateContactEmails(
  actions: { actionType: string; payloadJson: string }[],
  participantEmailMap: Map<string, string>,
): void {
  for (const action of actions) {
    if (action.actionType !== 'create_contact') continue
    const payload = safeParsePayloadJson(action.payloadJson)
    if (payload.email) continue
    const name = typeof payload.name === 'string' ? payload.name.trim() : ''
    if (!name) continue
    // Try exact name match first, then partial (first part before / or ,)
    const email = participantEmailMap.get(name.toLowerCase())
      ?? findPartialNameMatch(name, participantEmailMap)
    if (email) {
      payload.email = email
      action.payloadJson = JSON.stringify(payload)
    }
  }
}

function enrichDraftReplyTargets(
  draftReplies: { to: string; toName?: string; subject: string; body: string; context?: string }[],
  participantEmailMap: Map<string, string>,
): void {
  const knownEmails = new Set(participantEmailMap.values())
  for (const reply of draftReplies) {
    const toEmail = reply.to.trim().toLowerCase()
    if (knownEmails.has(toEmail)) continue
    // The LLM hallucinated an email — try to resolve via toName
    const toName = (reply.toName || '').trim()
    if (!toName) continue
    const correctedEmail = participantEmailMap.get(toName.toLowerCase())
      ?? findPartialNameMatch(toName, participantEmailMap)
    if (correctedEmail) {
      reply.to = correctedEmail
    }
  }
}

function buildFullTextForExtraction(email: InboxEmail): string {
  let text = email.rawText || ''
  if (!text && email.rawHtml) {
    text = htmlToPlainText(email.rawHtml, { maxInputChars: MAX_INBOX_OPS_HTML_PARSE_INPUT })
  }
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\t/g, ' ')
    .replace(/ {2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function deduplicateCompanyActions<T extends { actionType: string; payloadJson: string }>(
  actions: T[],
): T[] {
  // Collect company names that will be auto-created by person actions via companyName field
  const personCompanyNames = new Set<string>()
  for (const action of actions) {
    if (action.actionType !== 'create_contact') continue
    const payload = safeParsePayloadJson(action.payloadJson)
    if (normalized(payload.type) === 'person' && normalized(payload.companyName)) {
      personCompanyNames.add(normalized(payload.companyName))
    }
  }
  if (personCompanyNames.size === 0) return actions

  const prerequisites: T[] = []
  const remaining = actions.filter((action) => {
    if (action.actionType !== 'create_contact') return true
    const payload = safeParsePayloadJson(action.payloadJson)
    if (normalized(payload.type) !== 'company' || !personCompanyNames.has(normalized(payload.name))) return true
    if (payload.email || payload.phone) prerequisites.push(action)
    return false
  })
  return [...prerequisites, ...remaining]
}

function findPartialNameMatch(name: string, map: Map<string, string>): string | undefined {
  const lower = name.toLowerCase()
  // Split on common separators (e.g. "Marco Rossi / Rossi Imports S.r.l.")
  const parts = lower.split(/\s*[\/,]\s*/).map((p) => p.trim()).filter(Boolean)
  for (const part of parts) {
    const match = map.get(part)
    if (match) return match
  }
  // Try matching first+last name against map keys
  for (const [mapName, mapEmail] of map) {
    if (lower.includes(mapName) || mapName.includes(lower)) {
      return mapEmail
    }
    for (const part of parts) {
      if (part.includes(mapName) || mapName.includes(part)) {
        return mapEmail
      }
    }
  }
  return undefined
}
