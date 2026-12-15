import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  getLookupValuesByKind,
  type PrivacyCountResult,
  type PrivacyEraseOptions,
  type PrivacyEraseResult,
  type PrivacyEraseTableBreakdown,
  type PrivacyExportResult,
  type PrivacyHandler,
  type PrivacyLookup,
  type PrivacyRecordRef,
  type PrivacyRequest,
  type PrivacyRetainedEntry,
  type PrivacyScope,
  type PrivacySubject,
} from '@open-mercato/shared/modules/privacy'
import {
  MarketingConsent,
  MarketingConsentEvent,
  MarketingContactPreference,
  MarketingCustomerScoreEntry,
  MarketingMessageSend,
  MarketingMessageSendEvent,
  MarketingProductWatch,
  MarketingReferralCode,
  MarketingReferralRedemption,
  MarketingSubjectErasure,
  MarketingSurveyPrompt,
} from '../data/entities'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function scopeWhere(scope: PrivacyScope): Record<string, unknown> {
  if (!scope.organizationId) {
    return { tenantId: scope.tenantId }
  }
  return {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
  }
}

type ResolvedMarketingRecords = {
  consents: MarketingConsent[]
  consentEvents: MarketingConsentEvent[]
  preferences: MarketingContactPreference[]
  scoreEntries: MarketingCustomerScoreEntry[]
  messageSends: MarketingMessageSend[]
  messageSendEvents: MarketingMessageSendEvent[]
  productWatches: MarketingProductWatch[]
  referralCodes: MarketingReferralCode[]
  referralRedemptions: MarketingReferralRedemption[]
  surveyPrompts: MarketingSurveyPrompt[]
  subjectErasures: MarketingSubjectErasure[]
}

export function createMarketingAutomationPrivacyHandler(em: EntityManager): PrivacyHandler {
  const resolveRecords = async (
    targetEm: EntityManager,
    request: PrivacyRequest,
  ): Promise<ResolvedMarketingRecords> => {
    const empty: ResolvedMarketingRecords = {
      consents: [],
      consentEvents: [],
      preferences: [],
      scoreEntries: [],
      messageSends: [],
      messageSendEvents: [],
      productWatches: [],
      referralCodes: [],
      referralRedemptions: [],
      surveyPrompts: [],
      subjectErasures: [],
    }
    if (!request.scope.tenantId) return empty

    const personIds = new Set<string>(
      getLookupValuesByKind(request.lookup, 'person_id').filter((id) => UUID_RE.test(id)),
    )
    if (request.subject?.kind === 'customers:person' && UUID_RE.test(request.subject.id)) {
      personIds.add(request.subject.id)
    }
    if (personIds.size === 0) return empty

    const ids = Array.from(personIds)
    const base = scopeWhere(request.scope)
    const decryptScope = { tenantId: request.scope.tenantId, organizationId: request.scope.organizationId }

    const [
      consents,
      consentEvents,
      preferences,
      scoreEntries,
      messageSends,
      productWatches,
      referralCodes,
      referralRedemptions,
      surveyPrompts,
      subjectErasures,
    ] = await Promise.all([
      targetEm.find(MarketingConsent, { ...base, subjectEntityId: { $in: ids } }),
      targetEm.find(MarketingConsentEvent, { ...base, subjectEntityId: { $in: ids } }),
      targetEm.find(MarketingContactPreference, { ...base, subjectEntityId: { $in: ids } }),
      targetEm.find(MarketingCustomerScoreEntry, { ...base, subjectEntityId: { $in: ids } }),
      targetEm.find(MarketingMessageSend, { ...base, subjectEntityId: { $in: ids } }),
      targetEm.find(MarketingProductWatch, { ...base, subjectEntityId: { $in: ids } }),
      targetEm.find(MarketingReferralCode, { ...base, referrerEntityId: { $in: ids } }),
      targetEm.find(MarketingReferralRedemption, {
        ...base,
        $or: [{ referrerEntityId: { $in: ids } }, { referredEntityId: { $in: ids } }],
      }),
      findWithDecryption(targetEm, MarketingSurveyPrompt, { ...base, subjectEntityId: { $in: ids } }, undefined, decryptScope),
      targetEm.find(MarketingSubjectErasure, { ...base, subjectEntityId: { $in: ids } }),
    ])

    const sendIds = messageSends.map((s) => s.id)
    const messageSendEvents = sendIds.length > 0
      ? await targetEm.find(MarketingMessageSendEvent, { ...base, sendId: { $in: sendIds } })
      : []

    return {
      consents,
      consentEvents,
      preferences,
      scoreEntries,
      messageSends,
      messageSendEvents,
      productWatches,
      referralCodes,
      referralRedemptions,
      surveyPrompts,
      subjectErasures,
    }
  }

  return {
    async findSubjects(scope: PrivacyScope, lookup: PrivacyLookup): Promise<PrivacySubject[]> {
      if (!scope.tenantId) return []
      const personIds = getLookupValuesByKind(lookup, 'person_id').filter((id) => UUID_RE.test(id))
      if (personIds.length === 0) return []

      const base = scopeWhere(scope)
      const [consents, prefs, scores, sends, watches, codes, redemptions, surveys] = await Promise.all([
        em.find(MarketingConsent, { ...base, subjectEntityId: { $in: personIds } }, { fields: ['subjectEntityId'] }),
        em.find(MarketingContactPreference, { ...base, subjectEntityId: { $in: personIds } }, { fields: ['subjectEntityId'] }),
        em.find(MarketingCustomerScoreEntry, { ...base, subjectEntityId: { $in: personIds } }, { fields: ['subjectEntityId'] }),
        em.find(MarketingMessageSend, { ...base, subjectEntityId: { $in: personIds } }, { fields: ['subjectEntityId'] }),
        em.find(MarketingProductWatch, { ...base, subjectEntityId: { $in: personIds } }, { fields: ['subjectEntityId'] }),
        em.find(MarketingReferralCode, { ...base, referrerEntityId: { $in: personIds } }, { fields: ['referrerEntityId'] }),
        em.find(
          MarketingReferralRedemption,
          { ...base, $or: [{ referrerEntityId: { $in: personIds } }, { referredEntityId: { $in: personIds } }] },
          { fields: ['referrerEntityId', 'referredEntityId'] },
        ),
        em.find(MarketingSurveyPrompt, { ...base, subjectEntityId: { $in: personIds } }, { fields: ['subjectEntityId'] }),
      ])

      const found = new Map<string, PrivacySubject>()
      const add = (id: string | null | undefined) => {
        if (id && UUID_RE.test(id)) found.set(id, { kind: 'customers:person', id })
      }
      for (const r of consents) add(r.subjectEntityId)
      for (const r of prefs) add(r.subjectEntityId)
      for (const r of scores) add(r.subjectEntityId)
      for (const r of sends) add(r.subjectEntityId)
      for (const r of watches) add(r.subjectEntityId)
      for (const r of codes) add(r.referrerEntityId)
      for (const r of redemptions) {
        if (r.referrerEntityId && personIds.includes(r.referrerEntityId)) add(r.referrerEntityId)
        if (r.referredEntityId && personIds.includes(r.referredEntityId)) add(r.referredEntityId)
      }
      for (const r of surveys) add(r.subjectEntityId)
      return Array.from(found.values())
    },

    async countSubject(request: PrivacyRequest): Promise<PrivacyCountResult> {
      const records = await resolveRecords(em, request)
      const sections = [
        ...(records.consents.length > 0 ? [{ key: 'marketing_consents', records: records.consents.length }] : []),
        ...(records.consentEvents.length > 0 ? [{ key: 'marketing_consent_events', records: records.consentEvents.length }] : []),
        ...(records.preferences.length > 0 ? [{ key: 'marketing_contact_preferences', records: records.preferences.length }] : []),
        ...(records.scoreEntries.length > 0 ? [{ key: 'marketing_customer_score_entries', records: records.scoreEntries.length }] : []),
        ...(records.messageSends.length > 0 ? [{ key: 'marketing_message_sends', records: records.messageSends.length }] : []),
        ...(records.messageSendEvents.length > 0 ? [{ key: 'marketing_message_send_events', records: records.messageSendEvents.length }] : []),
        ...(records.productWatches.length > 0 ? [{ key: 'marketing_product_watches', records: records.productWatches.length }] : []),
        ...(records.referralCodes.length > 0 ? [{ key: 'marketing_referral_codes', records: records.referralCodes.length }] : []),
        ...(records.referralRedemptions.length > 0 ? [{ key: 'marketing_referral_redemptions', records: records.referralRedemptions.length }] : []),
        ...(records.surveyPrompts.length > 0 ? [{ key: 'marketing_survey_prompts', records: records.surveyPrompts.length }] : []),
        ...(records.subjectErasures.length > 0 ? [{ key: 'marketing_subject_erasures', records: records.subjectErasures.length }] : []),
      ]
      return { sections, files: 0 }
    },

    async exportSubject(request: PrivacyRequest): Promise<PrivacyExportResult> {
      const records = await resolveRecords(em, request)
      const sections: PrivacyExportResult['sections'] = []

      if (records.consents.length > 0) {
        sections.push({
          key: 'marketing_consents',
          records: records.consents.map((c) => ({
            id: c.id,
            channel: c.channel,
            state: c.state,
            reason: c.reason ?? null,
            source: c.source,
            createdAt: toIso(c.createdAt),
            updatedAt: toIso(c.updatedAt),
          })),
        })
      }
      if (records.consentEvents.length > 0) {
        sections.push({
          key: 'marketing_consent_events',
          records: records.consentEvents.map((e) => ({
            id: e.id,
            channel: e.channel,
            state: e.state,
            reason: e.reason ?? null,
            source: e.source,
            campaignId: e.campaignId ?? null,
            occurredAt: toIso(e.occurredAt),
          })),
        })
      }
      if (records.preferences.length > 0) {
        sections.push({
          key: 'marketing_contact_preferences',
          records: records.preferences.map((p) => ({
            id: p.id,
            maxPerWeek: p.maxPerWeek ?? null,
            pausedUntil: toIso(p.pausedUntil),
            locale: p.locale ?? null,
            source: p.source,
            updatedAt: toIso(p.updatedAt),
          })),
        })
      }
      if (records.scoreEntries.length > 0) {
        sections.push({
          key: 'marketing_customer_score_entries',
          records: records.scoreEntries.map((s) => ({
            id: s.id,
            points: s.points,
            reason: s.reason ?? null,
            source: s.source,
            campaignId: s.campaignId ?? null,
            occurredAt: toIso(s.occurredAt),
          })),
        })
      }
      if (records.productWatches.length > 0) {
        sections.push({
          key: 'marketing_product_watches',
          records: records.productWatches.map((w) => ({
            id: w.id,
            sku: w.sku,
            currencyCode: w.currencyCode,
            watchedPriceGross: w.watchedPriceGross ?? null,
            notifiedCount: w.notifiedCount,
            createdAt: toIso(w.createdAt),
          })),
        })
      }
      if (records.referralCodes.length > 0) {
        sections.push({
          key: 'marketing_referral_codes',
          records: records.referralCodes.map((c) => ({
            id: c.id,
            code: c.code,
            createdAt: toIso(c.createdAt),
          })),
        })
      }
      if (records.referralRedemptions.length > 0) {
        sections.push({
          key: 'marketing_referral_redemptions',
          records: records.referralRedemptions.map((r) => ({
            id: r.id,
            codeId: r.codeId,
            status: r.status,
            orderId: r.orderId ?? null,
            convertedAt: toIso(r.convertedAt),
            createdAt: toIso(r.createdAt),
          })),
        })
      }
      if (records.messageSends.length > 0) {
        sections.push({
          key: 'marketing_message_sends',
          records: records.messageSends.map((s) => ({
            id: s.id,
            campaignId: s.campaignId ?? null,
            channel: s.channel,
            status: s.status,
            sentAt: toIso(s.sentAt),
          })),
        })
      }
      if (records.messageSendEvents.length > 0) {
        sections.push({
          key: 'marketing_message_send_events',
          records: records.messageSendEvents.map((e) => ({
            id: e.id,
            sendId: e.sendId ?? null,
            type: e.type,
            occurredAt: toIso(e.occurredAt),
          })),
        })
      }
      if (records.surveyPrompts.length > 0) {
        sections.push({
          key: 'marketing_survey_prompts',
          records: records.surveyPrompts.map((p) => ({
            id: p.id,
            campaignId: p.campaignId,
            question: p.question,
            score: p.score ?? null,
            comment: p.comment ?? null,
            askedAt: toIso(p.askedAt),
            answeredAt: toIso(p.answeredAt),
          })),
        })
      }

      return { sections }
    },

    async eraseSubject(request: PrivacyRequest, opts: PrivacyEraseOptions): Promise<PrivacyEraseResult> {
      const runErase = async (ownerEm: EntityManager): Promise<PrivacyEraseResult> => {
        const records = await resolveRecords(ownerEm, request)

        const retained: PrivacyRetainedEntry[] = []
        if (records.consents.length > 0) {
          retained.push({
            table: 'marketing_consents',
            count: records.consents.length,
            reason: 'legal_retention',
            retainedUntil: null,
            disposition: 'independent_evidence',
            ...(request.subject ? { subject: request.subject } : {}),
          })
        }
        if (records.consentEvents.length > 0) {
          retained.push({
            table: 'marketing_consent_events',
            count: records.consentEvents.length,
            reason: 'legal_retention',
            retainedUntil: null,
            disposition: 'independent_evidence',
            ...(request.subject ? { subject: request.subject } : {}),
          })
        }
        if (records.subjectErasures.length > 0) {
          retained.push({
            table: 'marketing_subject_erasures',
            count: records.subjectErasures.length,
            reason: 'legal_retention',
            retainedUntil: null,
            disposition: 'independent_evidence',
            ...(request.subject ? { subject: request.subject } : {}),
          })
        }

        const touched: PrivacyRecordRef[] = []
        const deletedRefs: PrivacyRecordRef[] = []
        const anonymizedRefs: PrivacyRecordRef[] = []
        const pushDeleted = (entityType: string, recordId: string, organizationId: string) => {
          const ref: PrivacyRecordRef = { entityType, recordId, organizationId }
          touched.push(ref)
          deletedRefs.push(ref)
        }
        const pushAnonymized = (entityType: string, recordId: string, organizationId: string) => {
          const ref: PrivacyRecordRef = { entityType, recordId, organizationId }
          touched.push(ref)
          anonymizedRefs.push(ref)
        }

        for (const p of records.preferences) pushDeleted('marketing_automation:marketing_contact_preference', p.id, p.organizationId)
        for (const s of records.scoreEntries) pushDeleted('marketing_automation:marketing_customer_score_entry', s.id, s.organizationId)
        for (const w of records.productWatches) pushDeleted('marketing_automation:marketing_product_watch', w.id, w.organizationId)
        for (const c of records.referralCodes) pushDeleted('marketing_automation:marketing_referral_code', c.id, c.organizationId)
        for (const r of records.referralRedemptions) pushDeleted('marketing_automation:marketing_referral_redemption', r.id, r.organizationId)
        for (const sp of records.surveyPrompts) pushDeleted('marketing_automation:marketing_survey_prompt', sp.id, sp.organizationId)

        for (const send of records.messageSends) pushAnonymized('marketing_automation:marketing_message_send', send.id, send.organizationId)
        for (const evt of records.messageSendEvents) pushAnonymized('marketing_automation:marketing_message_send_event', evt.id, evt.organizationId)

        const tableBreakdown: PrivacyEraseTableBreakdown[] = [
          ...(records.preferences.length > 0 ? [{ table: 'marketing_contact_preferences', action: 'delete' as const, count: records.preferences.length }] : []),
          ...(records.scoreEntries.length > 0 ? [{ table: 'marketing_customer_score_entries', action: 'delete' as const, count: records.scoreEntries.length }] : []),
          ...(records.productWatches.length > 0 ? [{ table: 'marketing_product_watches', action: 'delete' as const, count: records.productWatches.length }] : []),
          ...(records.referralCodes.length > 0 ? [{ table: 'marketing_referral_codes', action: 'delete' as const, count: records.referralCodes.length }] : []),
          ...(records.referralRedemptions.length > 0 ? [{ table: 'marketing_referral_redemptions', action: 'delete' as const, count: records.referralRedemptions.length }] : []),
          ...(records.surveyPrompts.length > 0 ? [{ table: 'marketing_survey_prompts', action: 'delete' as const, count: records.surveyPrompts.length }] : []),
          ...(records.messageSends.length > 0 ? [{ table: 'marketing_message_sends', action: 'anonymize' as const, count: records.messageSends.length }] : []),
          ...(records.messageSendEvents.length > 0 ? [{ table: 'marketing_message_send_events', action: 'anonymize' as const, count: records.messageSendEvents.length }] : []),
          ...retained.map((entry) => ({
            table: entry.table,
            action: 'retain' as const,
            count: entry.count,
            reason: entry.reason,
          })),
        ]

        if (opts.dryRun) {
          return {
            deleted: deletedRefs.length,
            anonymized: anonymizedRefs.length,
            retained,
            touched,
            filesToDelete: [],
            deletedRefs,
            anonymizedRefs,
            blockers: [],
            tableBreakdown,
          }
        }

        if (records.preferences.length > 0) {
          await ownerEm.nativeDelete(MarketingContactPreference, { id: { $in: records.preferences.map((r) => r.id) } })
        }
        if (records.scoreEntries.length > 0) {
          await ownerEm.nativeDelete(MarketingCustomerScoreEntry, { id: { $in: records.scoreEntries.map((r) => r.id) } })
        }
        if (records.productWatches.length > 0) {
          await ownerEm.nativeDelete(MarketingProductWatch, { id: { $in: records.productWatches.map((r) => r.id) } })
        }
        if (records.referralRedemptions.length > 0) {
          await ownerEm.nativeDelete(MarketingReferralRedemption, { id: { $in: records.referralRedemptions.map((r) => r.id) } })
        }
        if (records.referralCodes.length > 0) {
          await ownerEm.nativeDelete(MarketingReferralCode, { id: { $in: records.referralCodes.map((r) => r.id) } })
        }
        if (records.surveyPrompts.length > 0) {
          await ownerEm.nativeDelete(MarketingSurveyPrompt, { id: { $in: records.surveyPrompts.map((r) => r.id) } })
        }

        for (const send of records.messageSends) {
          send.subjectEntityId = null
          send.suppressionReason = null
        }
        for (const evt of records.messageSendEvents) {
          evt.linkUrl = null
        }

        await ownerEm.flush()

        return {
          deleted: deletedRefs.length,
          anonymized: anonymizedRefs.length,
          retained,
          touched,
          filesToDelete: [],
          deletedRefs,
          anonymizedRefs,
          blockers: [],
          tableBreakdown,
        }
      }

      if (!opts.dryRun && opts.execution?.withReceipt) {
        return opts.execution.withReceipt('erase', (tx) => runErase(tx))
      }
      return runErase(em)
    },
  }
}
