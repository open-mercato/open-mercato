import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken } from '@open-mercato/core/modules/core/__integration__/helpers/api'
import { readJsonSafe } from '@open-mercato/core/modules/core/__integration__/helpers/generalFixtures'
import {
  cancelThenDeleteClaimIfPossible,
  createClaimFixture,
  createClaimLine,
  listClaimLines,
  readClaim,
  readWarrantyClaimSettings,
  restoreWarrantyClaimSettings,
  saveWarrantyClaimSettings,
  submitClaim,
  updateClaimLine,
  uniqueLabel,
  type ClaimItem,
  type WarrantyClaimSettingsResult,
} from './helpers'

export const integrationMeta = { dependsOnModules: ['warranty_claims'] }

const DAY_MS = 24 * 60 * 60 * 1000

type TriageSuggestionResponse = {
  eligibility?: { status?: string }
  lines?: Array<{
    lineId?: string
    eligibility?: {
      status?: string
      warrantyExpiresAt?: string | null
    }
    suggestedPath?: string
  }>
  risk?: { level?: string }
}

async function enableLightAutoApprove(
  request: APIRequestContext,
  token: string,
  current: WarrantyClaimSettingsResult,
): Promise<WarrantyClaimSettingsResult> {
  return saveWarrantyClaimSettings(
    request,
    token,
    {
      slaHours: 48,
      slaPauseOnInfoRequested: true,
      slaAtRiskThresholdPct: 75,
      autoApproveEnabled: true,
      autoApproveMaxAmount: 100,
      autoApproveCurrencyCode: 'USD',
      autoApproveRequireInWarranty: true,
      adjudicationUseRules: false,
    },
    current.updatedAt,
  )
}

async function readTriageSuggestion(
  request: APIRequestContext,
  token: string,
  claimId: string,
): Promise<TriageSuggestionResponse> {
  const response = await apiRequest(request, 'POST', '/api/warranty_claims/ai/suggest', {
    token,
    data: { claimId },
  })
  const body = await readJsonSafe<TriageSuggestionResponse>(response)
  expect(response.status(), `ai/suggest should return 200: ${JSON.stringify(body)}`).toBe(200)
  return body ?? {}
}

async function submitAndRead(
  request: APIRequestContext,
  token: string,
  claim: ClaimItem,
): Promise<ClaimItem> {
  const response = await submitClaim(request, token, claim.id!, claim.updatedAt)
  expect(response.status(), `submit should return 200 for ${claim.id}`).toBe(200)
  return readClaim(request, token, claim.id!)
}

function isoDate(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString()
}

test.describe('TC-WC-11113: unified warranty coverage decisions across triage and adjudication', () => {
  test('aligns triage suggestions and light adjudication across extended, shortened, missing-term, manual-status, and high-risk claims', async ({
    request,
  }) => {
    test.slow()
    const adminToken = await getAuthToken(request, 'admin')
    const stamp = uniqueLabel('tc-wc-11113')
    const settingsBefore = await readWarrantyClaimSettings(request, adminToken)
    const createdClaimIds: string[] = []

    const purchaseDatePast = isoDate(-400)
    const extendedExpiry = isoDate(365)
    const shortenedExpiry = isoDate(-30)

    try {
      await enableLightAutoApprove(request, adminToken, settingsBefore)

      const trackCreated = (id: string) => {
        createdClaimIds.push(id)
      }

      const extendedOnCreate = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Extended Create ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [
          {
            lineNo: 1,
            sku: `WC-11113-EXT-CREATE-${stamp}`,
            serialNumber: `SER-11113-EXT-CREATE-${stamp}`,
            purchaseDate: purchaseDatePast,
            warrantyMonths: 1,
            warrantyExpiresAt: extendedExpiry,
            creditAmount: 50,
            qtyClaimed: 1,
          },
        ],
      }, trackCreated)
      const extendedCreateLines = await listClaimLines(request, adminToken, extendedOnCreate.id!)
      expect(extendedCreateLines[0]?.warrantyStatus).toBe('in_warranty')
      const extendedCreateSuggest = await readTriageSuggestion(request, adminToken, extendedOnCreate.id!)
      expect(extendedCreateSuggest.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect(extendedCreateSuggest.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(extendedExpiry.slice(0, 10))
      const getSuggestResponse = await apiRequest(
        request,
        'GET',
        `/api/warranty_claims/ai/suggest?claimId=${encodeURIComponent(extendedOnCreate.id!)}`,
        { token: adminToken },
      )
      expect(getSuggestResponse.status()).toBe(200)
      const getSuggestBody = await readJsonSafe<TriageSuggestionResponse>(getSuggestResponse)
      expect(getSuggestBody?.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect(getSuggestBody?.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(extendedExpiry.slice(0, 10))
      expect((await submitAndRead(request, adminToken, extendedOnCreate)).status).toBe('approved')

      const extendedViaLineCreate = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Extended Line ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [],
      }, trackCreated)
      const extendedLineResponse = await createClaimLine(
        request,
        adminToken,
        {
          claimId: extendedViaLineCreate.id,
          lineNo: 1,
          sku: `WC-11113-EXT-LINE-${stamp}`,
          serialNumber: `SER-11113-EXT-LINE-${stamp}`,
          purchaseDate: purchaseDatePast,
          warrantyMonths: 1,
          warrantyExpiresAt: extendedExpiry,
          warrantyStatus: 'out_of_warranty',
          creditAmount: 50,
          qtyClaimed: 1,
        },
        extendedViaLineCreate.updatedAt,
      )
      expect(extendedLineResponse.status()).toBe(201)
      const extendedClaimAfterLine = await readClaim(request, adminToken, extendedViaLineCreate.id!)
      const extendedLineItems = await listClaimLines(request, adminToken, extendedViaLineCreate.id!)
      expect(extendedLineItems[0]?.warrantyStatus, 'intake snapshot should remain preserved').toBe('out_of_warranty')
      const extendedLineSuggest = await readTriageSuggestion(request, adminToken, extendedViaLineCreate.id!)
      expect(extendedLineSuggest.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect(extendedLineSuggest.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(extendedExpiry.slice(0, 10))
      expect((await submitAndRead(request, adminToken, extendedClaimAfterLine)).status).toBe('approved')

      const updatedExtendedTermResponse = await updateClaimLine(
        request,
        adminToken,
        {
          id: extendedLineItems[0]?.id,
          claimId: extendedViaLineCreate.id,
          warrantyMonths: 6,
        },
        extendedLineItems[0]?.updatedAt,
      )
      expect(updatedExtendedTermResponse.status()).toBe(200)
      const extendedLineAfterTermEdit = await listClaimLines(request, adminToken, extendedViaLineCreate.id!)
      expect(extendedLineAfterTermEdit[0]?.warrantyMonths).toBe(6)
      expect(extendedLineAfterTermEdit[0]?.warrantyExpiresAt?.slice(0, 10)).toBe(extendedExpiry.slice(0, 10))
      expect(extendedLineAfterTermEdit[0]?.warrantyStatus).toBe('in_warranty')

      const shortenedViaLineCreate = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Shortened Line ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [],
      }, trackCreated)
      const shortenedLineResponse = await createClaimLine(
        request,
        adminToken,
        {
          claimId: shortenedViaLineCreate.id,
          lineNo: 1,
          sku: `WC-11113-SHORT-${stamp}`,
          serialNumber: `SER-11113-SHORT-${stamp}`,
          purchaseDate: purchaseDatePast,
          warrantyMonths: 36,
          warrantyExpiresAt: shortenedExpiry,
          warrantyStatus: 'in_warranty',
          creditAmount: 50,
          qtyClaimed: 1,
        },
        shortenedViaLineCreate.updatedAt,
      )
      expect(shortenedLineResponse.status()).toBe(201)
      const shortenedClaimAfterLine = await readClaim(request, adminToken, shortenedViaLineCreate.id!)
      const shortenedLines = await listClaimLines(request, adminToken, shortenedViaLineCreate.id!)
      expect(shortenedLines[0]?.warrantyStatus, 'intake snapshot should remain preserved').toBe('in_warranty')
      const shortenedSuggest = await readTriageSuggestion(request, adminToken, shortenedViaLineCreate.id!)
      expect(shortenedSuggest.lines?.[0]?.eligibility?.status).toBe('out_of_warranty')
      expect(shortenedSuggest.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(shortenedExpiry.slice(0, 10))
      expect(shortenedSuggest.lines?.[0]?.suggestedPath).toBe('deny')
      expect((await submitAndRead(request, adminToken, shortenedClaimAfterLine)).status).toBe('submitted')

      const missingTermWithExpiry = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Missing Term Expiry ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [
          {
            lineNo: 1,
            sku: `WC-11113-NO-TERM-EXP-${stamp}`,
            serialNumber: `SER-11113-NO-TERM-EXP-${stamp}`,
            purchaseDate: null,
            warrantyMonths: null,
            warrantyExpiresAt: extendedExpiry,
            creditAmount: 50,
            qtyClaimed: 1,
          },
        ],
      }, trackCreated)
      const missingTermExpiryLines = await listClaimLines(request, adminToken, missingTermWithExpiry.id!)
      expect(missingTermExpiryLines[0]?.warrantyStatus).toBe('in_warranty')
      const missingTermExpirySuggest = await readTriageSuggestion(request, adminToken, missingTermWithExpiry.id!)
      expect(missingTermExpirySuggest.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect(missingTermExpirySuggest.lines?.[0]?.eligibility?.warrantyExpiresAt).toBe(extendedExpiry.slice(0, 10))
      expect((await submitAndRead(request, adminToken, missingTermWithExpiry)).status).toBe('approved')

      const missingTermManual = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Manual Status ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [
          {
            lineNo: 1,
            sku: `WC-11113-MANUAL-${stamp}`,
            serialNumber: `SER-11113-MANUAL-${stamp}`,
            purchaseDate: null,
            warrantyMonths: null,
            warrantyExpiresAt: null,
            warrantyStatus: 'in_warranty',
            creditAmount: 50,
            qtyClaimed: 1,
          },
        ],
      }, trackCreated)
      const manualSuggest = await readTriageSuggestion(request, adminToken, missingTermManual.id!)
      expect(manualSuggest.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect((await submitAndRead(request, adminToken, missingTermManual)).status).toBe('approved')

      const missingAllFacts = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Unknown ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [
          {
            lineNo: 1,
            sku: `WC-11113-UNK-${stamp}`,
            serialNumber: `SER-11113-UNK-${stamp}`,
            creditAmount: 50,
            qtyClaimed: 1,
          },
        ],
      }, trackCreated)
      const unknownSuggest = await readTriageSuggestion(request, adminToken, missingAllFacts.id!)
      expect(unknownSuggest.lines?.[0]?.eligibility?.status).toBe('unknown')
      expect(unknownSuggest.lines?.[0]?.suggestedPath).toBe('repair_review')
      expect((await submitAndRead(request, adminToken, missingAllFacts)).status).toBe('submitted')

      const duplicateSerial = `SER-11113-RISK-${stamp}`
      await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Risk Prior ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [
          {
            lineNo: 1,
            sku: `WC-11113-RISK-${stamp}`,
            serialNumber: duplicateSerial,
            purchaseDate: purchaseDatePast,
            warrantyMonths: 1,
            warrantyExpiresAt: extendedExpiry,
            creditAmount: 50,
            qtyClaimed: 1,
          },
        ],
      }, trackCreated)
      const coveredHighRiskClaim = await createClaimFixture(request, adminToken, {
        claimType: 'warranty',
        customerName: `QA WC 11113 Risk Target ${stamp}`,
        reasonCode: 'defective',
        currencyCode: 'USD',
        lines: [
          {
            lineNo: 1,
            sku: `WC-11113-RISK-${stamp}`,
            serialNumber: duplicateSerial,
            purchaseDate: purchaseDatePast,
            warrantyMonths: 1,
            warrantyExpiresAt: extendedExpiry,
            warrantyStatus: 'out_of_warranty',
            creditAmount: 50,
            qtyClaimed: 1,
          },
        ],
      }, trackCreated)
      const riskSuggest = await readTriageSuggestion(request, adminToken, coveredHighRiskClaim.id!)
      expect(riskSuggest.risk?.level).toBe('high')
      expect(riskSuggest.lines?.[0]?.eligibility?.status).toBe('in_warranty')
      expect(riskSuggest.eligibility?.status).toBe('review_required')
      expect((await submitAndRead(request, adminToken, coveredHighRiskClaim)).status).toBe('submitted')
    } finally {
      try {
        await restoreWarrantyClaimSettings(request, adminToken, settingsBefore)
      } finally {
        for (const claimId of createdClaimIds.reverse()) {
          await cancelThenDeleteClaimIfPossible(request, adminToken, claimId)
        }
      }
    }
  })
})
