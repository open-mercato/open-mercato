/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import {
  PORTAL_BRIDGE_RECONNECTED_EVENT_ID,
  PORTAL_EVENT_DOM_NAME,
} from '@open-mercato/ui/portal/hooks/usePortalAppEvent'

const apiCallMock = jest.fn()
let disposeErrorReporter: (() => void) | undefined
const reportErrorMock = jest.fn()
const routerReplaceMock = jest.fn()
const mockConfirm = jest.fn()
const optimisticLockHeadersMock = jest.fn()


jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: routerReplaceMock, push: jest.fn() }),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  withScopedApiRequestHeaders: async <T,>(headers: Record<string, string>, operation: () => Promise<T>) => {
    optimisticLockHeadersMock(headers)
    return operation()
  },
}))

const portalAuthState = { auth: { user: { id: 'customer-user-1' }, loading: false, resolvedFeatures: ['portal.warranty_claims.manage'] } }

jest.mock('@open-mercato/ui/portal/PortalContext', () => ({
  usePortalContext: () => portalAuthState,
}))

jest.mock('@open-mercato/ui/backend/injection/useGuardedMutation', () => ({
  useGuardedMutation: () => ({
    runMutation: async <T,>({ operation }: { operation: () => Promise<T> }) => operation(),
    retryLastMutation: async () => true,
  }),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import enDict from '../i18n/en.json'
import WarrantyClaimPortalDetailPage from '../frontend/[orgSlug]/portal/claims/[id]/page'

function buildClaim(overrides: Record<string, unknown> = {}) {
  return {
    id: 'claim-1',
    claimNumber: 'WTY-000042',
    claimType: 'warranty',
    status: 'in_review',
    priority: 'normal',
    orderId: 'order-1',
    orderNumber: 'SO-10231',
    reasonCode: 'buckle_failure',
    rejectionReasonCode: null,
    resolutionSummary: null,
    submittedAt: '2026-06-15T10:00:00.000Z',
    resolvedAt: null,
    closedAt: null,
    createdAt: '2026-06-15T09:00:00.000Z',
    updatedAt: '2026-06-16T10:00:00.000Z',
    lines: [
      {
        id: 'line-1',
        lineNo: 1,
        sku: 'TM-45-BLK',
        productName: 'TrailMaster 45L Backpack',
        serialNumber: null,
        faultCode: null,
        faultDescription: null,
        qtyClaimed: '1',
        qtyApproved: null,
        lineStatus: 'approved',
        disposition: null,
        creditAmount: null,
      },
    ],
    ...overrides,
  }
}

type TimelineEventSeed = {
  id: string
  kind: string
  body: string | null
  payload: Record<string, unknown> | null
  actorCustomerId: string | null
  createdAt: string
}

function statusChange(id: string, from: string, to: string, createdAt: string): TimelineEventSeed {
  return { id, kind: 'status_changed', body: null, payload: { from, to }, actorCustomerId: null, createdAt }
}

function mockClaimResponses(
  claim: Record<string, unknown>,
  reasons: Array<{ value: string; label: string }> | null = null,
  commentBody = 'Please send a photo of the damaged buckle.',
  statusEvents: TimelineEventSeed[] = [],
) {
  apiCallMock.mockImplementation(async (url: string, options?: { method?: string }) => {
    if (url === '/api/warranty_claims/portal/options' && reasons) {
      return { ok: true, status: 200, result: { ok: true, result: { reasons, faultCodes: [] } } }
    }
    if (url.startsWith('/api/warranty_claims/portal/claims/')) {
      return { ok: true, status: 200, result: { item: claim } }
    }
    if (url.startsWith('/api/warranty_claims/portal/events')) {
      return {
        ok: true,
        status: 200,
        result: {
          items: [
            {
              id: 'event-1',
              kind: 'comment',
              body: commentBody,
              payload: null,
              actorCustomerId: null,
              createdAt: '2026-06-16T09:00:00.000Z',
            },
            ...statusEvents,
          ],
        },
      }
    }
    if (url.startsWith('/api/warranty_claims/portal/attachments')) {
      if (options?.method === 'DELETE') {
        return { ok: true, status: 200, result: { ok: true } }
      }
      return {
        ok: true,
        status: 200,
        result: {
          items: [
            {
              id: 'attachment-1',
              url: '/files/receipt.pdf',
              downloadUrl: '/files/receipt.pdf?download=1',
              fileName: 'receipt.pdf',
              fileSize: 1024,
              mimeType: 'application/pdf',
              thumbnailUrl: '',
              createdAt: '2026-06-16T08:00:00.000Z',
            },
          ],
        },
      }
    }
    throw new Error(`[internal] Unexpected apiCall in test: ${url}`)
  })
}

function failTimelineRequests(failures = Number.POSITIVE_INFINITY) {
  const respond = apiCallMock.getMockImplementation()
  let remaining = failures
  apiCallMock.mockImplementation(async (url: string, options?: { method?: string }) => {
    if (url.startsWith('/api/warranty_claims/portal/events') && !options?.method && remaining > 0) {
      remaining -= 1
      return { ok: false, status: 500, result: null }
    }
    return respond?.(url, options)
  })
}

function dispatchPortalEvent(id: string, claimId: string) {
  fireEvent(window, new CustomEvent(PORTAL_EVENT_DOM_NAME, {
    detail: {
      id,
      payload: { claimId },
      timestamp: Date.now(),
      organizationId: 'organization-1',
    },
  }))
}

function dispatchPortalReconnect() {
  fireEvent(window, new CustomEvent(PORTAL_EVENT_DOM_NAME, {
    detail: {
      id: PORTAL_BRIDGE_RECONNECTED_EVENT_ID,
      payload: {},
      timestamp: Date.now(),
    },
  }))
}

function deferResponse<Response>() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((complete) => { resolve = complete })
  return { promise, resolve }
}

describe('WarrantyClaimPortalDetailPage (portal claim tracker)', () => {
  afterEach(() => { disposeErrorReporter?.() })

  beforeEach(() => {
    jest.clearAllMocks()
    portalAuthState.auth.resolvedFeatures = ['portal.warranty_claims.manage']
    apiCallMock.mockReset()
    mockConfirm.mockResolvedValue(true)
  })

  it('renders the tracker card for an in-review claim', async () => {
    mockClaimResponses(buildClaim())

    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(view.getByRole('heading', { level: 1 }).textContent).toContain('buckle_failure')
    expect(view.getByText(/Submitted .* from your order SO-10231/)).toBeTruthy()
    expect(view.getByText('We are reviewing your claim. You will hear from us soon. No action is needed right now.')).toBeTruthy()

    expect(view.getByText('Claim received')).toBeTruthy()
    expect(view.getByText('Decision')).toBeTruthy()
    expect(view.getByText('Ship items back')).toBeTruthy()
    expect(view.getByText('Resolved')).toBeTruthy()
    expect(view.getByText('Now')).toBeTruthy()

    expect(view.getByText('Your items')).toBeTruthy()
    expect(view.getByText('TrailMaster 45L Backpack')).toBeTruthy()
    expect(view.getByText('TM-45-BLK, Qty 1')).toBeTruthy()
    expect(view.getByText('Approved')).toBeTruthy()

    expect(view.getByText('Activity')).toBeTruthy()
    expect(view.getByText('Our team replied')).toBeTruthy()
    expect(view.getByText('Please send a photo of the damaged buckle.')).toBeTruthy()
    expect(view.getByText('You added an attachment')).toBeTruthy()
    expect(view.getByText('receipt.pdf').closest('a')?.getAttribute('href')).toBe('/files/receipt.pdf?download=1')
    expect(view.queryByRole('button', { name: 'Replace receipt.pdf' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Delete receipt.pdf' })).toBeNull()
    expect(view.queryByLabelText('Choose replacement file')).toBeNull()

    expect(view.getByText('Message support')).toBeTruthy()
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBeTruthy()
    expect(view.getByText('Attach files')).toBeTruthy()
    expect(view.getByText('Send')).toBeTruthy()

    expect(view.queryByText('Withdraw claim')).toBeNull()
    expect(view.queryByText('Submit claim')).toBeNull()
  })

  it('titles the claim with the dictionary label of a tenant-defined reason code', async () => {
    mockClaimResponses(
      buildClaim({ reasonCode: 'defect' }),
      [{ value: 'defect', label: 'Manufacturing defect' }],
    )

    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByRole('heading', { level: 1 }).textContent).toBe('Manufacturing defect, Warranty claim'))
    expect(apiCallMock).toHaveBeenCalledWith('/api/warranty_claims/portal/options')
  })

  it('prefers the translated label over the dictionary label for a seeded reason code', async () => {
    mockClaimResponses(
      buildClaim({ reasonCode: 'warranty-defect' }),
      [{ value: 'warranty-defect', label: 'Tenant defect label' }],
    )

    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith('/api/warranty_claims/portal/options'))
    await waitFor(() => expect(view.getByRole('heading', { level: 1 }).textContent).toBe('Warranty defect, Warranty claim'))
  })

  it('falls back to the raw reason code when the dictionary options cannot be loaded', async () => {
    mockClaimResponses(buildClaim({ reasonCode: 'defect' }))

    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())
    expect(view.getByRole('heading', { level: 1 }).textContent).toBe('defect, Warranty claim')
  })

  it.each([
    ['tenant-rejection', 'Tenant service policy exclusion', 'Tenant service policy exclusion'],
    ['out-of-warranty', 'Tenant replacement text', 'Out of warranty'],
    ['unknown-rejection', null, 'unknown-rejection'],
    ['unavailable-rejection', undefined, 'unavailable-rejection'],
    ['empty-label', '', 'empty-label'],
  ])('renders the rejection banner with translation and dictionary fallbacks for %s', async (code, label, expected) => {
    mockClaimResponses(buildClaim({
      status: 'rejected',
      rejectionReasonCode: code,
      rejectionReasonLabel: label,
      resolutionSummary: 'Contact support to appeal.',
    }))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    expect(await view.findByText('This claim was rejected.')).toBeTruthy()
    expect(view.getByText(`Reason: ${expected}`)).toBeTruthy()
    expect(view.getByText('Contact support to appeal.')).toBeTruthy()
  })

  function trackerStepIds(container: HTMLElement): string[] {
    return Array.from(container.querySelectorAll('[data-tracker-step]'))
      .map((step) => `${step.getAttribute('data-tracker-step')}:${step.getAttribute('data-tracker-state')}`)
  }

  function trackerStep(container: HTMLElement, id: string): HTMLElement {
    const step = container.querySelector<HTMLElement>(`[data-tracker-step="${id}"]`)
    if (!step) throw new Error(`[internal] Tracker step not rendered: ${id}`)
    return step
  }

  it('ends the tracker of a rejected claim at the decision with the rejection date', async () => {
    mockClaimResponses(
      buildClaim({ status: 'rejected', rejectionReasonCode: 'out-of-warranty' }),
      null,
      undefined,
      [
        statusChange('event-2', 'submitted', 'in_review', '2026-06-16T10:00:00.000Z'),
        statusChange('event-3', 'in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
      ],
    )
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
    const decision = trackerStep(view.container, 'decision')
    expect(decision.textContent).toContain('Decision')
    expect(decision.textContent).toContain('Rejected')
    expect(decision.textContent).toContain('Jun 18')
    expect(decision.textContent).not.toContain('You will get a replacement, repair or refund decision.')
    expect(view.queryByText('Ship items back')).toBeNull()
    expect(view.queryByText('Resolved')).toBeNull()
    expect(view.queryByText('Now')).toBeNull()
  })

  it('shows a rejected claim without a readable rejection date and still ends the tracker', async () => {
    mockClaimResponses(buildClaim({ status: 'rejected', rejectionReasonCode: 'out-of-warranty' }))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
    expect(view.queryByText('Now')).toBeNull()
  })

  it('marks the pending items of a rejected claim as rejected and keeps decided items as they are', async () => {
    const baseLine = buildClaim().lines[0]
    mockClaimResponses(buildClaim({
      status: 'rejected',
      rejectionReasonCode: 'out-of-warranty',
      lines: [
        { ...baseLine, id: 'line-1', productName: 'Pending item', lineStatus: 'pending' },
        { ...baseLine, id: 'line-2', lineNo: 2, productName: 'Approved item', lineStatus: 'approved' },
      ],
    }))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('Pending item')).toBeTruthy())

    const badges = Array.from(view.container.querySelectorAll('[data-claim-line-status]'))
      .map((badge) => `${badge.getAttribute('data-claim-line-status')}:${badge.textContent}`)
    expect(badges).toEqual(['rejected:Rejected', 'approved:Approved'])
    expect(view.queryByText('Pending')).toBeNull()
  })

  it('keeps the pending badge on the items of a claim that is still open', async () => {
    const baseLine = buildClaim().lines[0]
    mockClaimResponses(buildClaim({ lines: [{ ...baseLine, lineStatus: 'pending' }] }))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    expect(await view.findByText('Pending')).toBeTruthy()
  })

  it.each([
    ['submitted', ['received:complete', 'cancelled:ended']],
    ['info_requested', ['received:complete', 'cancelled:ended']],
    ['awaiting_return', ['received:complete', 'review:complete', 'decision:complete', 'cancelled:ended']],
  ])('ends the tracker of a claim cancelled from %s where it stopped', async (fromStatus, expectedSteps) => {
    const baseLine = buildClaim().lines[0]
    mockClaimResponses(
      buildClaim({ status: 'cancelled', lines: [{ ...baseLine, lineStatus: 'pending' }] }),
      null,
      undefined,
      [statusChange('event-2', fromStatus, 'cancelled', '2026-06-19T10:00:00.000Z')],
    )
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(trackerStepIds(view.container)).toEqual(expectedSteps)
    const cancelled = trackerStep(view.container, 'cancelled')
    expect(cancelled.textContent).toContain('Cancelled')
    expect(cancelled.textContent).toContain('Jun 19')
    expect(view.queryByText('Now')).toBeNull()
    expect(view.queryByText('Resolved')).toBeNull()
    expect(view.container.querySelector('[data-claim-line-status]')?.textContent).toBe('Cancelled')
  })

  it('shows only the cancelled step for a draft that was withdrawn before it was submitted', async () => {
    mockClaimResponses(
      buildClaim({ status: 'cancelled', submittedAt: null }),
      null,
      undefined,
      [statusChange('event-2', 'draft', 'cancelled', '2026-06-19T10:00:00.000Z')],
    )
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(trackerStepIds(view.container)).toEqual(['cancelled:ended'])
  })

  it('claims no more progress than the submission when the cancellation is missing from the timeline', async () => {
    mockClaimResponses(buildClaim({ status: 'cancelled' }))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'cancelled:ended'])
  })

  it('keeps the rejected tracker and banner after a rejected claim is closed', async () => {
    mockClaimResponses(
      buildClaim({
        status: 'closed',
        rejectionReasonCode: 'out-of-warranty',
        resolutionSummary: 'Contact support to appeal.',
        closedAt: '2026-06-20T10:00:00.000Z',
      }),
      null,
      undefined,
      [
        statusChange('event-2', 'in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
        statusChange('event-3', 'rejected', 'closed', '2026-06-20T10:00:00.000Z'),
      ],
    )
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    expect(await view.findByText('This claim was rejected.')).toBeTruthy()
    expect(view.getByText('Reason: Out of warranty')).toBeTruthy()
    expect(view.getByText('Contact support to appeal.')).toBeTruthy()
    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
    expect(trackerStep(view.container, 'decision').textContent).toContain('Jun 18')
  })

  it('preserves the closure outcome outside the page and lets the customer read earlier comments', async () => {
    mockClaimResponses(buildClaim({ status: 'closed', closedAt: '2026-06-20T10:00:00.000Z' }))
    const respond = apiCallMock.getMockImplementation()
    apiCallMock.mockImplementation(async (url: string, options?: { method?: string }) => {
      if (!url.startsWith('/api/warranty_claims/portal/events?')) return respond?.(url, options)
      const older = url.includes('&cursor=older')
      const comment = { id: older ? '1' : '2', kind: 'comment', body: older ? 'Past reply.' : 'Recent reply.' }
      return {
        ok: true,
        result: {
          items: [comment],
          nextCursor: older ? null : 'older',
          endingTransitions: older ? undefined : [
            statusChange('event-2', 'in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
            statusChange('event-3', 'rejected', 'closed', '2026-06-20T10:00:00.000Z'),
          ],
        },
      }
    })
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    expect(await view.findByText('This claim was rejected.')).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Load older events' }))
    expect(await view.findByText('Past reply.')).toBeTruthy()
    expect(view.getByText('Recent reply.')).toBeTruthy()
    expect(view.queryByText('Load older events')).toBeNull()
    expect(trackerStep(view.container, 'decision').textContent).toContain('Jun 18')
  })

  it.each([true, false])('keeps loaded events after older-page rejection with telemetry enabled: %s', async (telemetryEnabled) => {
    mockClaimResponses(buildClaim({ status: 'closed', closedAt: '2026-06-20T10:00:00.000Z' }))
    const respond = apiCallMock.getMockImplementation()
    const failure = new Error('[internal] Older timeline transport failed')
    if (telemetryEnabled) disposeErrorReporter = registerTelemetryErrorReporter((...args) => reportErrorMock(...args))
    apiCallMock.mockImplementation(async (url: string, options?: { method?: string }) => {
      if (!url.startsWith('/api/warranty_claims/portal/events?')) return respond?.(url, options)
      if (url.includes('&cursor=older')) throw failure
      return {
        ok: true,
        result: {
          items: [{ id: 'recent', kind: 'comment', body: 'Recent reply.' }],
          nextCursor: 'older',
          endingTransitions: [
            statusChange('event-2', 'in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
            statusChange('event-3', 'rejected', 'closed', '2026-06-20T10:00:00.000Z'),
          ],
        },
      }
    })
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    expect(await view.findByText('This claim was rejected.')).toBeTruthy()
    const button = view.getByRole('button', { name: 'Load older events' })
    fireEvent.click(button)
    await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false))
    expect(view.getByText('Recent reply.')).toBeTruthy()
    expect(view.getByText('This claim was rejected.')).toBeTruthy()
    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
    expect(view.getByRole('button', { name: 'Load older events' })).toBe(button)
    if (telemetryEnabled) {
      expect(reportErrorMock).toHaveBeenCalledTimes(1)
      expect(reportErrorMock).toHaveBeenCalledWith(failure, {
        module: 'warranty_claims', code: 'warranty_claims.portal_older_events_load_failed',
      })
    } else expect(reportErrorMock).not.toHaveBeenCalled()
  })

  it('shows every step complete for a claim closed after it was resolved, even if it was rejected earlier', async () => {
    mockClaimResponses(
      buildClaim({
        status: 'closed',
        rejectionReasonCode: 'out-of-warranty',
        resolvedAt: '2026-06-21T10:00:00.000Z',
        closedAt: '2026-06-22T10:00:00.000Z',
      }),
      null,
      undefined,
      [
        statusChange('event-2', 'in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
        statusChange('event-3', 'rejected', 'in_review', '2026-06-19T10:00:00.000Z'),
        statusChange('event-4', 'inspecting', 'resolved', '2026-06-21T10:00:00.000Z'),
        statusChange('event-5', 'resolved', 'closed', '2026-06-22T10:00:00.000Z'),
      ],
    )
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(trackerStepIds(view.container)).toEqual([
      'received:complete',
      'review:complete',
      'decision:complete',
      'return:complete',
      'resolved:complete',
    ])
    expect(view.queryByText('This claim was rejected.')).toBeNull()
  })

  function closedAfterRejectionClaim() {
    const baseLine = buildClaim().lines[0]
    return buildClaim({
      status: 'closed',
      rejectionReasonCode: 'out-of-warranty',
      resolutionSummary: 'Contact support to appeal.',
      closedAt: '2026-06-20T10:00:00.000Z',
      lines: [
        { ...baseLine, id: 'line-1', productName: 'Pending item', lineStatus: 'pending' },
        { ...baseLine, id: 'line-2', lineNo: 2, productName: 'Approved item', lineStatus: 'approved' },
      ],
    })
  }

  const closedAfterRejectionEvents = [
    statusChange('event-2', 'in_review', 'rejected', '2026-06-18T10:00:00.000Z'),
    statusChange('event-3', 'rejected', 'closed', '2026-06-20T10:00:00.000Z'),
  ]

  function expectNeutralClosedClaim(view: ReturnType<typeof renderWithProviders>) {
    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'closed:closed'])
    expect(trackerStep(view.container, 'closed').textContent).toContain('Jun 20')
    expect(view.container.querySelector('[data-claim-banner-tone]')?.getAttribute('data-claim-banner-tone')).toBe('info')
    expect(view.getByText('Contact support to appeal.')).toBeTruthy()
    expect(view.queryByText('This claim was rejected.')).toBeNull()
    expect(view.queryByText('Reason: Out of warranty')).toBeNull()
    expect(view.queryByText('Ship items back')).toBeNull()
    expect(view.queryByText('Resolved')).toBeNull()
    const badges = Array.from(view.container.querySelectorAll('[data-claim-line-status]'))
      .map((badge) => `${badge.getAttribute('data-claim-line-status')}:${badge.textContent}`)
    expect(badges).toEqual(['closed:Closed', 'approved:Approved'])
  }

  it('shows a neutral closed tracker when the timeline of a closed claim cannot be loaded', async () => {
    mockClaimResponses(closedAfterRejectionClaim(), null, undefined, closedAfterRejectionEvents)
    failTimelineRequests()
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    expect(await view.findByText('This claim is closed.')).toBeTruthy()
    expectNeutralClosedClaim(view)
  })

  it('shows a neutral closed tracker when the loaded timeline does not say how the claim was closed', async () => {
    mockClaimResponses(closedAfterRejectionClaim(), null, undefined, [closedAfterRejectionEvents[0]])
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    expect(await view.findByText('This claim is closed.')).toBeTruthy()
    expectNeutralClosedClaim(view)
  })

  it('replaces the neutral closed tracker with the rejection once the timeline loads', async () => {
    mockClaimResponses(closedAfterRejectionClaim(), null, undefined, closedAfterRejectionEvents)
    failTimelineRequests(1)
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    expect(await view.findByText('This claim is closed.')).toBeTruthy()

    act(() => dispatchPortalReconnect())

    expect(await view.findByText('This claim was rejected.')).toBeTruthy()
    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
    expect(view.queryByText('This claim is closed.')).toBeNull()
  })

  it('ignores a previous resolved closure when refreshed detail shows a new closure', async () => {
    const previousClosedAt = '2026-06-17T10:00:00.000Z'
    mockClaimResponses(
      buildClaim({ status: 'closed', closedAt: previousClosedAt }),
      null,
      undefined,
      [statusChange('previous-closure', 'resolved', 'closed', previousClosedAt)],
    )
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    await waitFor(() => expect(trackerStepIds(view.container)).toContain('resolved:complete'))

    mockClaimResponses(closedAfterRejectionClaim(), null, undefined, closedAfterRejectionEvents)
    failTimelineRequests(1)
    act(() => dispatchPortalReconnect())

    expect(await view.findByText('This claim is closed.')).toBeTruthy()
    expectNeutralClosedClaim(view)

    act(() => dispatchPortalReconnect())

    expect(await view.findByText('This claim was rejected.')).toBeTruthy()
    expect(trackerStepIds(view.container)).toEqual(['received:complete', 'review:complete', 'decision:ended'])
  })

  it('shows Replace and Delete on submitted claims and deletes a persisted portal attachment after confirmation', async () => {
    mockClaimResponses(buildClaim({ status: 'submitted' }))

    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('receipt.pdf')).toBeTruthy())
    expect(view.getByRole('button', { name: 'Replace receipt.pdf' })).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: 'Delete receipt.pdf' }))

    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(apiCallMock).toHaveBeenCalledWith(
      '/api/warranty_claims/portal/attachments?attachmentId=attachment-1',
      { method: 'DELETE', credentials: 'include' },
    ))
  })

  it('refreshes a matching status change while keeping the draft mounted and editable', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const textarea = await view.findByPlaceholderText('Write a message to our support team…')
    fireEvent.change(textarea, { target: { value: 'My unfinished reply' } })
    textarea.focus()

    const updatedClaim = buildClaim({
      status: 'resolved',
      resolutionSummary: 'Your replacement has shipped.',
      resolvedAt: '2026-07-05T10:00:00.000Z',
      updatedAt: '2026-07-05T10:00:00.000Z',
    })
    mockClaimResponses(updatedClaim, null, 'We have completed the review.')
    const response = { ok: true, status: 200, result: { item: updatedClaim } }
    let finishRefresh: (() => void) | undefined
    const pendingDetail = new Promise<typeof response>((resolve) => {
      finishRefresh = () => resolve(response)
    })
    apiCallMock.mockImplementationOnce(() => pendingDetail)
    apiCallMock.mockClear()

    dispatchPortalEvent('warranty_claims.claim.portal_status_changed', 'claim-1')

    expect(apiCallMock).toHaveBeenCalledWith('/api/warranty_claims/portal/claims/claim-1')
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBe(textarea)
    expect(document.activeElement).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).value).toBe('My unfinished reply')
    fireEvent.change(textarea, { target: { value: 'My unfinished reply with more detail' } })

    await act(async () => { finishRefresh?.() })

    expect(await view.findByText('Your replacement has shipped.')).toBeTruthy()
    expect(await view.findByText('We have completed the review.')).toBeTruthy()
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).value).toBe('My unfinished reply with more detail')
    expect(document.activeElement).toBe(textarea)
    expect(apiCallMock.mock.calls.filter(([url]) => url === '/api/warranty_claims/portal/claims/claim-1')).toHaveLength(1)
    expect(apiCallMock.mock.calls.filter(([url]) => url === '/api/warranty_claims/portal/events?claimId=claim-1&pageSize=50')).toHaveLength(1)
  })

  it('refreshes only the timeline for a matching staff reply and preserves the comment draft', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const textarea = await view.findByPlaceholderText('Write a message to our support team…')
    fireEvent.change(textarea, { target: { value: 'Still writing my reply' } })
    mockClaimResponses(buildClaim(), null, 'Thank you, we received your photo.')
    apiCallMock.mockClear()

    dispatchPortalEvent('warranty_claims.claim.comment_added', 'claim-1')

    expect(await view.findByText('Thank you, we received your photo.')).toBeTruthy()
    expect(apiCallMock).toHaveBeenCalledTimes(1)
    expect(apiCallMock).toHaveBeenCalledWith('/api/warranty_claims/portal/events?claimId=claim-1&pageSize=50')
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).value).toBe('Still writing my reply')
  })

  it.each([true, false])('preserves the draft after a rejected timeline refresh with telemetry enabled: %s', async (telemetryEnabled) => {
    mockClaimResponses(buildClaim())
    if (telemetryEnabled) disposeErrorReporter = registerTelemetryErrorReporter((...args) => reportErrorMock(...args))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const textarea = await view.findByPlaceholderText('Write a message to our support team…')
    fireEvent.change(textarea, { target: { value: 'My reply before the timeline refresh failed' } })
    textarea.focus()
    const refreshError = new Error('[internal] Timeline transport failed')
    apiCallMock.mockRejectedValueOnce(refreshError)

    dispatchPortalEvent('warranty_claims.claim.comment_added', 'claim-1')

    expect(await view.findByText('Claim details could not be loaded.')).toBeTruthy()
    if (telemetryEnabled) {
      expect(reportErrorMock).toHaveBeenCalledTimes(1)
      expect(reportErrorMock).toHaveBeenCalledWith(refreshError, {
        module: 'warranty_claims',
        code: 'warranty_claims.portal_timeline_refresh_failed',
        attributes: { claimId: 'claim-1' },
      })
    } else {
      expect(reportErrorMock).not.toHaveBeenCalled()
    }
    expect(view.getByText('Please send a photo of the damaged buckle.')).toBeTruthy()
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).value).toBe('My reply before the timeline refresh failed')
    expect(document.activeElement).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).disabled).toBe(false)
    fireEvent.change(textarea, { target: { value: 'My reply remains editable' } })
    expect((textarea as HTMLTextAreaElement).value).toBe('My reply remains editable')
  })

  it('keeps the prior claim and usable draft visible when a background refresh fails', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const textarea = await view.findByPlaceholderText('Write a message to our support team…')
    fireEvent.change(textarea, { target: { value: 'My reply before the refresh failed' } })
    apiCallMock.mockResolvedValueOnce({ ok: false, status: 500, result: null })

    dispatchPortalEvent('warranty_claims.claim.portal_status_changed', 'claim-1')

    expect(await view.findByText('Claim details could not be loaded.')).toBeTruthy()
    expect(view.getByText('WTY-000042')).toBeTruthy()
    expect(view.getByText('We are reviewing your claim. You will hear from us soon. No action is needed right now.')).toBeTruthy()
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).value).toBe('My reply before the refresh failed')
    expect((textarea as HTMLTextAreaElement).disabled).toBe(false)
    fireEvent.change(textarea, { target: { value: 'My reply remains editable' } })
    expect((textarea as HTMLTextAreaElement).value).toBe('My reply remains editable')
  })

  it('keeps the newest status when an older refresh finishes last', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    await view.findByPlaceholderText('Write a message to our support team…')
    const newestResponse = {
      ok: true,
      status: 200,
      result: {
        item: buildClaim({ status: 'resolved', resolutionSummary: 'Final resolution confirmed.' }),
      },
    }
    const olderResponse = {
      ...newestResponse,
      result: { item: buildClaim({ status: 'info_requested' }) },
    }
    mockClaimResponses(newestResponse.result.item, null, 'Final review completed.')
    const olderRefresh = deferResponse<typeof olderResponse>()
    const newestRefresh = deferResponse<typeof newestResponse>()
    apiCallMock.mockReturnValueOnce(olderRefresh.promise).mockReturnValueOnce(newestRefresh.promise)
    apiCallMock.mockClear()

    dispatchPortalEvent('warranty_claims.claim.portal_status_changed', 'claim-1')
    dispatchPortalEvent('warranty_claims.claim.portal_status_changed', 'claim-1')
    expect(apiCallMock).toHaveBeenCalledTimes(2)

    await act(async () => { newestRefresh.resolve(newestResponse) })
    expect(await view.findByText('Final resolution confirmed.')).toBeTruthy()
    expect(await view.findByText('Final review completed.')).toBeTruthy()

    await act(async () => { olderRefresh.resolve(olderResponse) })
    expect(view.getByText('Final resolution confirmed.')).toBeTruthy()
    expect(view.getByText('Final review completed.')).toBeTruthy()
    expect(apiCallMock.mock.calls.filter(([url]) => url === '/api/warranty_claims/portal/events?claimId=claim-1&pageSize=50')).toHaveLength(1)
  })

  it('keeps the newest timeline when an older comment refresh finishes last', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    await view.findByPlaceholderText('Write a message to our support team…')
    const newestResponse = {
      ok: true,
      status: 200,
      result: {
        items: [{
          id: 'event-2',
          kind: 'comment',
          body: 'The latest staff reply.',
          payload: null,
          actorCustomerId: null,
          createdAt: '2026-07-05T10:00:00.000Z',
        }],
      },
    }
    const olderResponse = {
      ...newestResponse,
      result: { items: [{ ...newestResponse.result.items[0], id: 'event-1', body: 'An earlier staff reply.' }] },
    }
    const olderRefresh = deferResponse<typeof olderResponse>()
    const newestRefresh = deferResponse<typeof newestResponse>()
    apiCallMock.mockReturnValueOnce(olderRefresh.promise).mockReturnValueOnce(newestRefresh.promise)
    apiCallMock.mockClear()

    dispatchPortalEvent('warranty_claims.claim.comment_added', 'claim-1')
    dispatchPortalEvent('warranty_claims.claim.comment_added', 'claim-1')
    expect(apiCallMock).toHaveBeenCalledTimes(2)

    await act(async () => { newestRefresh.resolve(newestResponse) })
    expect(await view.findByText('The latest staff reply.')).toBeTruthy()

    await act(async () => { olderRefresh.resolve(olderResponse) })
    expect(view.getByText('The latest staff reply.')).toBeTruthy()
    expect(view.queryByText('An earlier staff reply.')).toBeNull()
  })

  it('refetches the claim and timeline on portal bridge reconnect while keeping the draft mounted', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const textarea = await view.findByPlaceholderText('Write a message to our support team…')
    fireEvent.change(textarea, { target: { value: 'Draft written while offline' } })
    textarea.focus()

    const updatedClaim = buildClaim({ status: 'resolved', resolutionSummary: 'Resolved while you were away.' })
    mockClaimResponses(updatedClaim, null, 'Reply missed during the gap.')
    const response = { ok: true, status: 200, result: { item: updatedClaim } }
    const pendingDetail = deferResponse<typeof response>()
    apiCallMock.mockReturnValueOnce(pendingDetail.promise)
    apiCallMock.mockClear()

    dispatchPortalReconnect()

    expect(apiCallMock).toHaveBeenCalledWith('/api/warranty_claims/portal/claims/claim-1')
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBe(textarea)
    expect(document.activeElement).toBe(textarea)

    await act(async () => { pendingDetail.resolve(response) })

    expect(await view.findByText('Resolved while you were away.')).toBeTruthy()
    expect(await view.findByText('Reply missed during the gap.')).toBeTruthy()
    expect(view.getByPlaceholderText('Write a message to our support team…')).toBe(textarea)
    expect((textarea as HTMLTextAreaElement).value).toBe('Draft written while offline')
    expect(document.activeElement).toBe(textarea)
  })

  it('keeps the newest claim when a reconnect refresh finishes after a later status refresh', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    await view.findByPlaceholderText('Write a message to our support team…')
    const newestResponse = {
      ok: true,
      status: 200,
      result: { item: buildClaim({ status: 'resolved', resolutionSummary: 'Newest resolution.' }) },
    }
    const olderResponse = { ...newestResponse, result: { item: buildClaim({ status: 'info_requested' }) } }
    mockClaimResponses(newestResponse.result.item)
    const reconnectRefresh = deferResponse<typeof olderResponse>()
    const statusRefresh = deferResponse<typeof newestResponse>()
    apiCallMock.mockReturnValueOnce(reconnectRefresh.promise).mockReturnValueOnce(statusRefresh.promise)
    apiCallMock.mockClear()

    dispatchPortalReconnect()
    dispatchPortalEvent('warranty_claims.claim.portal_status_changed', 'claim-1')
    expect(apiCallMock).toHaveBeenCalledTimes(2)

    await act(async () => { statusRefresh.resolve(newestResponse) })
    expect(await view.findByText('Newest resolution.')).toBeTruthy()

    await act(async () => { reconnectRefresh.resolve(olderResponse) })
    expect(view.getByText('Newest resolution.')).toBeTruthy()
  })

  it('ignores unrelated portal events and removes its subscriptions on unmount', async () => {
    mockClaimResponses(buildClaim())
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    await view.findByPlaceholderText('Write a message to our support team…')
    apiCallMock.mockClear()

    dispatchPortalEvent('warranty_claims.claim.portal_status_changed', 'claim-2')
    dispatchPortalEvent('warranty_claims.claim.comment_added', 'claim-2')
    dispatchPortalEvent('warranty_claims.claim.status_changed', 'claim-1')
    dispatchPortalEvent('sales.order.status_changed', 'claim-1')
    expect(apiCallMock).not.toHaveBeenCalled()

    view.unmount()
    dispatchPortalEvent('warranty_claims.claim.portal_status_changed', 'claim-1')
    dispatchPortalEvent('warranty_claims.claim.comment_added', 'claim-1')
    dispatchPortalReconnect()
    expect(apiCallMock).not.toHaveBeenCalled()
  })

  it('shows submit and withdraw actions with the draft banner for draft claims', async () => {
    mockClaimResponses(buildClaim({ status: 'draft', submittedAt: null }))

    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())

    expect(view.getByText('Submit claim')).toBeTruthy()
    expect(view.getByText('Withdraw claim')).toBeTruthy()
    expect(view.getByText('This claim is a draft. Submit it when you are ready so our team can review it.')).toBeTruthy()
  })

  it.each([
    { features: [], status: 'draft' },
    { features: ['portal.warranty_claims.view'], status: 'draft' },
    { features: ['portal.warranty_claims.view'], status: 'in_review' },
  ])('keeps viewer claim reads without offering mutations for $features on $status claims', async ({ features, status }) => {
    portalAuthState.auth.resolvedFeatures = features
    mockClaimResponses(buildClaim({ status }))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const link = (await view.findByText('receipt.pdf')).closest('a')
    expect(link?.getAttribute('href')).toBe('/files/receipt.pdf?download=1')
    expect(view.getByText('TrailMaster 45L Backpack')).toBeTruthy()
    expect(view.queryByRole('button', { name: 'Submit claim' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Withdraw claim' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Replace receipt.pdf' })).toBeNull()
    expect(view.queryByRole('button', { name: 'Delete receipt.pdf' })).toBeNull()
    expect(view.queryByRole('textbox')).toBeNull()
    expect(view.container.querySelector('input[type="file"]')).toBeNull()
    expect(apiCallMock.mock.calls.every(([, options]) => !options?.method)).toBe(true)
  })

  it.each(['*', 'portal.*', 'portal.warranty_claims.*'])('respects wildcard manage grants: %s', async (feature) => {
    portalAuthState.auth.resolvedFeatures = [feature]
    mockClaimResponses(buildClaim({ status: 'draft' }))
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    expect(await view.findByRole('button', { name: 'Submit claim' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Replace receipt.pdf' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Delete receipt.pdf' })).toBeTruthy()
    expect(view.getByRole('textbox')).toBeTruthy()
  })

  it('restores focus to the action trigger after a refused submit and Escape', async () => {
    mockClaimResponses(buildClaim({ status: 'draft' }))
    const implementation = apiCallMock.getMockImplementation()!
    apiCallMock.mockImplementation((url: string, options?: { method?: string }) => {
      if (url.endsWith('/submit')) return Promise.resolve({ ok: false, status: 403, result: { ok: false } })
      return implementation(url, options)
    })
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const trigger = await view.findByRole('button', { name: 'Submit claim' })
    trigger.focus()
    fireEvent.click(trigger)
    const dialog = await view.findByRole('dialog')
    fireEvent.keyDown(dialog, { key: 'Enter', ctrlKey: true })
    await view.findByText('The claim could not be submitted.')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('refreshes its own comment version before allowing the next claim action', async () => {
    const original = buildClaim({ status: 'draft' })
    const updated = { ...original, updatedAt: '2026-06-16T11:00:00.000Z' }
    mockClaimResponses(original)
    const implementation = apiCallMock.getMockImplementation()!
    let commentSaved = false
    const refresh = deferResponse<{ ok: boolean; status: number; result: { item: typeof updated } }>()
    apiCallMock.mockImplementation((url: string, options?: { method?: string }) => {
      if (url === '/api/warranty_claims/portal/events' && options?.method === 'POST') {
        commentSaved = true
        return Promise.resolve({ ok: true, status: 200, result: { ok: true } })
      }
      if (url === '/api/warranty_claims/portal/claims/claim-1' && commentSaved) return refresh.promise
      if (url.endsWith('/submit')) return Promise.resolve({ ok: true, status: 200, result: { ok: true } })
      return implementation(url, options)
    })
    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )
    const textarea = await view.findByRole('textbox')
    fireEvent.change(textarea, { target: { value: 'Here is the requested detail' } })
    fireEvent.submit(textarea.closest('form')!)
    await waitFor(() => expect(commentSaved).toBe(true))
    const trigger = view.getByRole('button', { name: 'Submit claim' }) as HTMLButtonElement
    expect(trigger.disabled).toBe(true)
    await act(async () => { refresh.resolve({ ok: true, status: 200, result: { item: updated } }) })
    await waitFor(() => expect(trigger.disabled).toBe(false))
    fireEvent.click(trigger)
    fireEvent.keyDown(await view.findByRole('dialog'), { key: 'Enter', ctrlKey: true })
    await waitFor(() => expect(optimisticLockHeadersMock).toHaveBeenCalledWith({
      'x-om-ext-optimistic-lock-expected-updated-at': updated.updatedAt,
    }))
  })

  it.each([
    ['resolved', { resolvedAt: '2026-07-05T10:00:00.000Z' }],
    ['closed', { resolvedAt: '2026-07-04T10:00:00.000Z', closedAt: '2026-07-06T10:00:00.000Z' }],
  ])('marks the final tracker step complete for %s claims', async (status, dates) => {
    mockClaimResponses(buildClaim({ status, ...dates }))

    const view = renderWithProviders(
      <WarrantyClaimPortalDetailPage params={{ orgSlug: 'acme-corp', id: 'claim-1' }} />,
      { dict: enDict },
    )

    await waitFor(() => expect(view.getByText('WTY-000042')).toBeTruthy())
    expect(view.queryByText('Now')).toBeNull()
    expect(view.getByText(status === 'closed' ? 'Jul 6' : 'Jul 5')).toBeTruthy()
  })
})
