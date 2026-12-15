import { validatePrivacyDeclaration } from '@open-mercato/shared/modules/privacy'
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
  MarketingSurveyPrompt,
} from '../data/entities'
import { createMarketingAutomationPrivacyHandler } from '../lib/privacy'
import privacy from '../privacy'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const PERSON_ID = '33333333-3333-4333-8333-333333333333'

describe('marketing_automation privacy', () => {
  it('validates privacy declaration', () => {
    const validated = validatePrivacyDeclaration('marketing_automation', privacy)
    expect(validated.dataClasses[0]?.id).toBe('marketing_automation.contacts')
    expect(validated.dataClasses[0]?.identifierKinds).toEqual(['person_id', 'email'])
  })

  it('exports subject data, deletes preferences/scores/watches/referrals/surveys, scrubs sends, and retains consent proof as independent_evidence', async () => {
    const consent = Object.assign(new MarketingConsent(), {
      id: '44444444-4444-4444-8444-444444444441',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      subjectEntityId: PERSON_ID,
      channel: 'email',
      state: 'subscribed',
      source: 'customer',
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    const consentEvent = Object.assign(new MarketingConsentEvent(), {
      id: '44444444-4444-4444-8444-444444444442',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      subjectEntityId: PERSON_ID,
      channel: 'email',
      state: 'subscribed',
      source: 'customer',
      occurredAt: new Date(),
    })
    const pref = Object.assign(new MarketingContactPreference(), {
      id: '44444444-4444-4444-8444-444444444443',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      subjectEntityId: PERSON_ID,
      maxPerWeek: 2,
      locale: 'pl',
      source: 'portal',
      updatedAt: new Date(),
    })
    const score = Object.assign(new MarketingCustomerScoreEntry(), {
      id: '44444444-4444-4444-8444-444444444444',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      subjectEntityId: PERSON_ID,
      points: 25,
      source: 'rule',
      occurredAt: new Date(),
    })
    const watch = Object.assign(new MarketingProductWatch(), {
      id: '44444444-4444-4444-8444-444444444445',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      subjectEntityId: PERSON_ID,
      sku: 'SKU-1',
      currencyCode: 'EUR',
      notifiedCount: 0,
      createdAt: new Date(),
    })
    const code = Object.assign(new MarketingReferralCode(), {
      id: '44444444-4444-4444-8444-444444444446',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      referrerEntityId: PERSON_ID,
      code: 'REF123',
      createdAt: new Date(),
    })
    const redemption = Object.assign(new MarketingReferralRedemption(), {
      id: '44444444-4444-4444-8444-444444444447',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      codeId: code.id,
      referrerEntityId: PERSON_ID,
      status: 'pending',
      createdAt: new Date(),
    })
    const survey = Object.assign(new MarketingSurveyPrompt(), {
      id: '44444444-4444-4444-8444-444444444448',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      subjectEntityId: PERSON_ID,
      campaignId: '55555555-5555-4555-8555-555555555555',
      runId: '55555555-5555-4555-8555-555555555556',
      stepId: 's1',
      question: 'How did we do?',
      score: 9,
      comment: 'Great service!',
      askedAt: new Date(),
    })
    const send = Object.assign(new MarketingMessageSend(), {
      id: '44444444-4444-4444-8444-444444444449',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      subjectEntityId: PERSON_ID,
      channel: 'email',
      status: 'sent',
      suppressionReason: 'cap',
      sentAt: new Date(),
    })
    const sendEvent = Object.assign(new MarketingMessageSendEvent(), {
      id: '44444444-4444-4444-8444-44444444444a',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      sendId: send.id,
      type: 'clicked',
      linkUrl: 'https://shop.example/promo',
      occurredAt: new Date(),
    })

    const em = {
      find: jest.fn(async (entity: unknown) => {
        if (entity === MarketingConsent) return [consent]
        if (entity === MarketingConsentEvent) return [consentEvent]
        if (entity === MarketingContactPreference) return [pref]
        if (entity === MarketingCustomerScoreEntry) return [score]
        if (entity === MarketingProductWatch) return [watch]
        if (entity === MarketingReferralCode) return [code]
        if (entity === MarketingReferralRedemption) return [redemption]
        if (entity === MarketingSurveyPrompt) return [survey]
        if (entity === MarketingMessageSend) return [send]
        if (entity === MarketingMessageSendEvent) return [sendEvent]
        return []
      }),
      nativeDelete: jest.fn(async () => 1),
      flush: jest.fn(async () => undefined),
    }

    const handler = createMarketingAutomationPrivacyHandler(em as never)
    const request = {
      scope: { tenantId: TENANT_ID, organizationId: ORG_ID },
      subject: { kind: 'customers:person', id: PERSON_ID },
      lookup: {},
    }

    const exported = await handler.exportSubject(request)
    expect(exported.sections.map((s) => s.key)).toEqual(
      expect.arrayContaining([
        'marketing_consents',
        'marketing_consent_events',
        'marketing_contact_preferences',
        'marketing_customer_score_entries',
        'marketing_product_watches',
        'marketing_referral_codes',
        'marketing_referral_redemptions',
        'marketing_message_sends',
        'marketing_survey_prompts',
      ]),
    )

    const result = await handler.eraseSubject!(request, { dryRun: false, mode: 'hard_delete' })
    expect(result.deleted).toBe(6)
    expect(result.anonymized).toBe(2)
    expect(result.blockers).toEqual([])
    expect(result.retained).toEqual([
      expect.objectContaining({
        table: 'marketing_consents',
        count: 1,
        reason: 'legal_retention',
        disposition: 'independent_evidence',
      }),
      expect.objectContaining({
        table: 'marketing_consent_events',
        count: 1,
        reason: 'legal_retention',
        disposition: 'independent_evidence',
      }),
    ])
    expect(send.subjectEntityId).toBeNull()
    expect(send.suppressionReason).toBeNull()
    expect(sendEvent.linkUrl).toBeNull()
    expect(em.nativeDelete).toHaveBeenCalledTimes(6)
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})
