/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import enDict from '../i18n/en.json'

jest.mock('@open-mercato/ui/primitives/rich-editor', () => ({ RichEditor: () => null }))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}))

jest.mock('@open-mercato/ui/ai/AiChat', () => ({
  AiChat: () => null,
}))

jest.mock('@open-mercato/ui/backend/DataTable', () => ({
  DataTable: ({ emptyState }: { emptyState?: React.ReactNode }) => emptyState ?? null,
}))

jest.mock('@open-mercato/ui/backend/utils/useCurrentUserId', () => ({
  useCurrentUserId: () => 'staff-user-1',
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

import { AiAssessButtons } from '../backend/components/AiAssessButtons'
import WarrantyClaimDetailPage from '../backend/warranty_claims/[id]/page'

const CLAIM_ID = '11111111-1111-4111-8111-111111111111'
const LINE_ID = '22222222-2222-4222-8222-222222222222'
const LINE_2_ID = '33333333-3333-4333-8333-333333333333'
const CLAIM_ATTACHMENT_ID = '44444444-4444-4444-8444-444444444444'
const LINE_ATTACHMENT_ID = '55555555-5555-4555-8555-555555555555'
const SECOND_CLAIM_ATTACHMENT_ID = '66666666-6666-4666-8666-666666666666'
const LINE_UPDATED_AT = '2026-10-25T10:15:00.000Z'

const fetchMock = jest.fn<Promise<Response>, [RequestInfo | URL, RequestInit?]>()

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function attachmentCalls() {
  return fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/attachments?'))
}

beforeEach(() => {
  jest.clearAllMocks()
  window.history.pushState({}, '', `/backend/warranty_claims/${CLAIM_ID}`)
  ;(window as unknown as { __omOriginalFetch?: typeof fetch }).__omOriginalFetch = fetchMock
})

afterEach(() => {
  delete (window as unknown as { __omOriginalFetch?: typeof fetch }).__omOriginalFetch
})

describe('AiAssessButtons (#13083)', () => {
  it('merges and deduplicates line-level and claim-level attachments when claimAttachments is omitted', async () => {
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), window.location.origin)
      if (url.pathname === '/api/attachments') {
        const entityId = url.searchParams.get('entityId')
        if (entityId === 'warranty_claims:warranty_claim_line') {
          return jsonResponse({
            items: [
              { id: LINE_ATTACHMENT_ID, fileName: 'line-photo.jpg' },
              { id: CLAIM_ATTACHMENT_ID, fileName: 'shared-receipt.pdf' },
            ],
          })
        }
        if (entityId === 'warranty_claims:warranty_claim') {
          return jsonResponse({
            items: [
              { id: CLAIM_ATTACHMENT_ID, fileName: 'shared-receipt.pdf' },
              { id: SECOND_CLAIM_ATTACHMENT_ID, fileName: 'claim-damage.png' },
            ],
          })
        }
      }
      if (url.pathname === '/api/warranty_claims/ai/assess') {
        return jsonResponse({
          status: 'ok',
          assessment: {
            damageType: 'crack',
            severity: 'moderate',
            probableCause: 'impact',
            misuseSuspected: false,
            confidence: 0.91,
            summary: 'Cracked outer casing visible in photo.',
          },
        })
      }
      throw new Error(`[internal] Unexpected request: ${url.toString()}`)
    })

    renderWithProviders(
      <AiAssessButtons
        claimId={CLAIM_ID}
        line={{ id: LINE_ID, updatedAt: LINE_UPDATED_AT, assessmentPayload: null }}
        canManage
        onRefresh={onRefresh}
      />,
      { dict: enDict },
    )

    const damageButton = await screen.findByRole('button', { name: enDict['warranty_claims.ai.assess.damage'] })
    expect(damageButton).toBeEnabled()
    expect(screen.getByRole('button', { name: enDict['warranty_claims.ai.assess.proof'] })).toBeEnabled()
    expect(screen.getByRole('combobox', { name: enDict['warranty_claims.ai.assess.attachment'] })).toBeInTheDocument()

    // Both line and claim attachment endpoints queried with forbidden-redirect opt-out.
    const calls = attachmentCalls()
    expect(calls).toHaveLength(2)
    for (const [, init] of calls) {
      expect(new Headers(init?.headers).get('x-om-forbidden-redirect')).toBe('0')
    }

    fireEvent.click(damageButton)

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('Cracked outer casing visible in photo.')).toBeInTheDocument()

    const assessCall = fetchMock.mock.calls.find(([input]) => String(input) === '/api/warranty_claims/ai/assess')
    expect(assessCall).toBeDefined()
    expect(new Headers(assessCall?.[1]?.headers).get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(LINE_UPDATED_AT)
    expect(JSON.parse(String(assessCall?.[1]?.body))).toEqual({
      claimId: CLAIM_ID,
      lineId: LINE_ID,
      attachmentId: LINE_ATTACHMENT_ID,
      kind: 'damage',
      updatedAt: LINE_UPDATED_AT,
    })
    expect(flash).toHaveBeenCalledWith(enDict['warranty_claims.ai.assess.flash.saved'], 'success')
  })

  it('reuses provided claimAttachments without a redundant claim-attachment fetch and keeps selection valid when attachments change', async () => {
    const onRefresh = jest.fn().mockResolvedValue(undefined)
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), window.location.origin)
      if (url.pathname === '/api/attachments') {
        expect(url.searchParams.get('entityId')).toBe('warranty_claims:warranty_claim_line')
        return jsonResponse({ items: [] })
      }
      if (url.pathname === '/api/warranty_claims/ai/assess') {
        return jsonResponse({
          status: 'ok',
          extraction: {
            purchaseDate: '2026-08-01',
            serialNumber: 'SN-900',
            merchant: 'Acme Store',
            confidence: 0.87,
          },
        })
      }
      throw new Error(`[internal] Unexpected request: ${url.toString()}`)
    })

    const view = renderWithProviders(
      <AiAssessButtons
        claimId={CLAIM_ID}
        line={{ id: LINE_ID, updatedAt: LINE_UPDATED_AT, assessmentPayload: null }}
        canManage
        canViewAttachments
        claimAttachments={[{ id: CLAIM_ATTACHMENT_ID, fileName: 'invoice.pdf' }]}
        onRefresh={onRefresh}
      />,
      { dict: enDict },
    )

    expect(await screen.findByRole('button', { name: enDict['warranty_claims.ai.assess.proof'] })).toBeEnabled()
    expect(attachmentCalls()).toHaveLength(1)

    // Replace claim attachments so the previous selected id is gone; selection must update automatically.
    view.rerender(
      <AiAssessButtons
        claimId={CLAIM_ID}
        line={{ id: LINE_ID, updatedAt: LINE_UPDATED_AT, assessmentPayload: null }}
        canManage
        canViewAttachments
        claimAttachments={[{ id: SECOND_CLAIM_ATTACHMENT_ID, fileName: 'replacement-receipt.pdf' }]}
        onRefresh={onRefresh}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: enDict['warranty_claims.ai.assess.proof'] }))

    await waitFor(() => expect(onRefresh).toHaveBeenCalledTimes(1))
    const assessCall = fetchMock.mock.calls.find(([input]) => String(input) === '/api/warranty_claims/ai/assess')
    expect(JSON.parse(String(assessCall?.[1]?.body))).toMatchObject({
      attachmentId: SECOND_CLAIM_ATTACHMENT_ID,
      kind: 'proof',
    })
  })

  it('renders a localized muted hint instead of null when canManage is true and no attachments exist', async () => {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input), window.location.origin)
      if (url.pathname === '/api/attachments') {
        return jsonResponse({ items: [] })
      }
      throw new Error(`[internal] Unexpected request: ${url.toString()}`)
    })

    renderWithProviders(
      <AiAssessButtons
        claimId={CLAIM_ID}
        line={{ id: LINE_ID, updatedAt: LINE_UPDATED_AT, assessmentPayload: null }}
        canManage
        canViewAttachments
        claimAttachments={[]}
        onRefresh={jest.fn().mockResolvedValue(undefined)}
      />,
      { dict: enDict },
    )

    expect(await screen.findByText(enDict['warranty_claims.ai.assess.noAttachments'])).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: enDict['warranty_claims.ai.assess.damage'] })).not.toBeInTheDocument()
  })

  it('skips /api/attachments calls and shows a permission note when canViewAttachments is false', async () => {
    fetchMock.mockImplementation(async (input) => {
      throw new Error(`[internal] Unexpected request: ${String(input)}`)
    })

    renderWithProviders(
      <AiAssessButtons
        claimId={CLAIM_ID}
        line={{ id: LINE_ID, updatedAt: LINE_UPDATED_AT, assessmentPayload: null }}
        canManage
        canViewAttachments={false}
        onRefresh={jest.fn().mockResolvedValue(undefined)}
      />,
      { dict: enDict },
    )

    expect(await screen.findByText(enDict['warranty_claims.ai.assess.attachmentsPermissionRequired'])).toBeInTheDocument()
    expect(attachmentCalls()).toHaveLength(0)
  })
})

describe('WarrantyClaimDetailPage AI assist tab (#13083)', () => {
  function setupDetailMocks(options: {
    status?: string
    granted?: string[]
    lines?: Array<Record<string, unknown>>
    claimAttachments?: Array<{ id: string; fileName: string }>
  }) {
    const status = options.status ?? 'submitted'
    const granted = options.granted ?? ['attachments.view', 'warranty_claims.claim.manage']
    const lines = options.lines ?? []
    const claimAttachments = options.claimAttachments ?? []

    fetchMock.mockImplementation(async (input) => {
      const url = String(input)
      if (url === '/api/auth/feature-check') {
        return jsonResponse({ ok: false, granted })
      }
      if (url === '/api/warranty_claims/settings-general') return jsonResponse({ result: {} })
      if (url.startsWith('/api/warranty_claims?')) {
        return jsonResponse({
          items: [{
            id: CLAIM_ID,
            claimNumber: 'WTY-013083',
            claimType: 'warranty',
            status,
            customerName: 'Acme Corp',
            currencyCode: 'USD',
            updatedAt: '2026-10-25T10:00:00.000Z',
          }],
        })
      }
      if (url.startsWith('/api/warranty_claims/lines?')) return jsonResponse({ items: lines })
      if (url.startsWith('/api/warranty_claims/events?')) return jsonResponse({ items: [] })
      if (url.startsWith('/api/warranty_claims/risk?')) {
        return jsonResponse({ ok: true, result: { level: 'none', signals: [] } })
      }
      if (url === '/api/warranty_claims/stats') return jsonResponse({ ok: true, result: {} })
      if (url.startsWith('/api/attachments?')) {
        const parsed = new URL(url, window.location.origin)
        const entityId = parsed.searchParams.get('entityId')
        if (entityId === 'warranty_claims:warranty_claim') {
          return jsonResponse({ items: claimAttachments })
        }
        return jsonResponse({ items: [] })
      }
      throw new Error(`[internal] Unexpected request: ${url}`)
    })
  }

  it('renders a headed per-line assessment panel, aligns productless line names, and uses claim-level attachments', async () => {
    setupDetailMocks({
      lines: [
        {
          id: LINE_ID,
          claimId: CLAIM_ID,
          lineNo: 1,
          productName: null,
          sku: null,
          serialNumber: null,
          qtyClaimed: 1,
          lineStatus: 'pending',
          updatedAt: LINE_UPDATED_AT,
          assessmentPayload: null,
        },
      ],
      claimAttachments: [{ id: CLAIM_ATTACHMENT_ID, fileName: 'claim-photo.jpg' }],
    })

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    expect(await screen.findByRole('heading', { name: 'WTY-013083', level: 1 })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: enDict['warranty_claims.detail.tabs.ai'] }))

    const panelHeading = await screen.findByRole('heading', { name: enDict['warranty_claims.ai.assess.panelTitle'], level: 3 })
    expect(panelHeading).toBeInTheDocument()
    const assessPanel = panelHeading.closest('div')?.parentElement
    expect(assessPanel).not.toBeNull()
    expect(within(assessPanel!).getByText(enDict['warranty_claims.ai.assess.panelSubtitle'])).toBeInTheDocument()

    // Productless line matches "Lines" tab ("Not set") without repeating a duplicate "Not set" subtitle
    // and never displays "Unnamed line".
    expect(screen.queryByText(enDict['warranty_claims.detail.lines.unnamed'])).not.toBeInTheDocument()
    expect(within(assessPanel!).getAllByText(enDict['warranty_claims.common.noValue'])).toHaveLength(1)

    // Staff can run AI assessment from the claim-level attachment.
    expect(await within(assessPanel!).findByRole('button', { name: enDict['warranty_claims.ai.assess.damage'] })).toBeEnabled()
    expect(within(assessPanel!).getByRole('button', { name: enDict['warranty_claims.ai.assess.proof'] })).toBeEnabled()
  })

  it('refreshes claim attachments when switching to the AI assist tab', async () => {
    let claimAttachmentPoll = 0
    setupDetailMocks({
      lines: [
        {
          id: LINE_ID,
          claimId: CLAIM_ID,
          lineNo: 1,
          productName: 'Sensor Unit',
          sku: 'SKU-SENSOR',
          serialNumber: 'SN-10',
          qtyClaimed: 1,
          lineStatus: 'pending',
          updatedAt: LINE_UPDATED_AT,
          assessmentPayload: null,
        },
      ],
    })
    const baseImpl = fetchMock.getMockImplementation()
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.startsWith('/api/attachments?')) {
        const parsed = new URL(url, window.location.origin)
        if (parsed.searchParams.get('entityId') === 'warranty_claims:warranty_claim') {
          claimAttachmentPoll += 1
          return jsonResponse({
            items: claimAttachmentPoll >= 2
              ? [{ id: CLAIM_ATTACHMENT_ID, fileName: 'uploaded-later.jpg' }]
              : [],
          })
        }
      }
      return baseImpl!(input, init)
    })

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    expect(await screen.findByRole('heading', { name: 'WTY-013083', level: 1 })).toBeInTheDocument()
    await waitFor(() => expect(claimAttachmentPoll).toBe(1))

    fireEvent.click(screen.getByRole('tab', { name: enDict['warranty_claims.detail.tabs.ai'] }))

    await waitFor(() => expect(claimAttachmentPoll).toBe(2))
    expect(await screen.findByRole('button', { name: enDict['warranty_claims.ai.assess.damage'] })).toBeEnabled()
  })

  it('hides the per-line assessment panel on non-mutable claims when no saved assessments exist', async () => {
    setupDetailMocks({
      status: 'closed',
      lines: [
        {
          id: LINE_ID,
          claimId: CLAIM_ID,
          lineNo: 1,
          productName: 'Closed Item',
          sku: 'SKU-CLOSED',
          serialNumber: null,
          qtyClaimed: 1,
          lineStatus: 'resolved',
          updatedAt: LINE_UPDATED_AT,
          assessmentPayload: null,
        },
      ],
    })

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    expect(await screen.findByRole('heading', { name: 'WTY-013083', level: 1 })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: enDict['warranty_claims.detail.tabs.ai'] }))

    expect(await screen.findByRole('heading', { name: enDict['warranty_claims.triage.panelTitle'], level: 3 })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: enDict['warranty_claims.ai.assess.panelTitle'], level: 3 })).not.toBeInTheDocument()
    expect(screen.queryByText('Closed Item')).not.toBeInTheDocument()
  })

  it('shows only lines with saved assessments on view-only claims', async () => {
    setupDetailMocks({
      status: 'submitted',
      granted: ['attachments.view'],
      lines: [
        {
          id: LINE_ID,
          claimId: CLAIM_ID,
          lineNo: 1,
          productName: 'Assessed Widget',
          sku: 'SKU-1',
          serialNumber: 'SN-1',
          qtyClaimed: 1,
          lineStatus: 'pending',
          updatedAt: LINE_UPDATED_AT,
          assessmentPayload: {
            damage: {
              damageType: 'dent',
              severity: 'minor',
              probableCause: 'shipping',
              misuseSuspected: false,
              confidence: 0.85,
              summary: 'Minor corner dent.',
            },
          },
        },
        {
          id: LINE_2_ID,
          claimId: CLAIM_ID,
          lineNo: 2,
          productName: 'Unassessed Widget',
          sku: 'SKU-2',
          serialNumber: null,
          qtyClaimed: 1,
          lineStatus: 'pending',
          updatedAt: LINE_UPDATED_AT,
          assessmentPayload: null,
        },
      ],
    })

    renderWithProviders(<WarrantyClaimDetailPage params={{ id: CLAIM_ID }} />, { dict: enDict })

    expect(await screen.findByRole('heading', { name: 'WTY-013083', level: 1 })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: enDict['warranty_claims.detail.tabs.ai'] }))

    expect(await screen.findByRole('heading', { name: enDict['warranty_claims.ai.assess.panelTitle'], level: 3 })).toBeInTheDocument()
    expect(screen.getByText('Assessed Widget')).toBeInTheDocument()
    expect(screen.getByText('Minor corner dent.')).toBeInTheDocument()
    expect(screen.queryByText('Unassessed Widget')).not.toBeInTheDocument()
  })
})
