/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { PrivacyRequestInboxClient } from '../backend/config/privacy/requests/components/PrivacyRequestInboxClient'
import { PrivacyRequestDetailClient } from '../backend/config/privacy/requests/[id]/components/PrivacyRequestDetailClient'
import { PrivacyRequestConfirmDialog } from '../backend/config/privacy/requests/[id]/components/PrivacyRequestConfirmDialog'
import { PortalPrivacyRequestClient } from '../frontend/[orgSlug]/portal/privacy-requests/components/PortalPrivacyRequestClient'

jest.mock('@open-mercato/shared/lib/i18n/context', () => {
  const translate = (key: string, fallback?: string) => fallback ?? key
  return { useT: () => translate }
})

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({ DataTable: () => null }))
jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({ useModuleEnabled: () => true }))
jest.mock('@open-mercato/ui/backend/conflicts', () => ({ surfaceRecordConflict: jest.fn() }))

const mockTriggerMutationEvent = jest.fn()
jest.mock('@open-mercato/ui/backend/injection/InjectionSpot', () => ({
  useInjectionSpotEvents: () => ({ triggerEvent: mockTriggerMutationEvent }),
}))

const apiCallMock = jest.fn()
const mockApiCallOrThrow = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
  apiCallOrThrow: (...args: unknown[]) => mockApiCallOrThrow(...args),
  withScopedApiRequestHeaders: (_headers: unknown, fn: () => unknown) => fn(),
}))

describe('Privacy UI client islands', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockTriggerMutationEvent.mockResolvedValue({ ok: true })
  })

  it('restores focus to the intake launcher when Escape closes the dialog', async () => {
    render(
      <PrivacyRequestInboxClient
        initialItems={[]}
        initialTotal={0}
        pageSize={20}
        canIntake
        capabilities={{
          available: true,
          actions: { export: true, anonymize: true, hard_delete: true },
          requireTwoPersonErasureApproval: false,
        }}
        scopeLabel="organization"
      />,
    )

    const launcher = screen.getByRole('button', { name: 'Record request' })
    launcher.focus()
    fireEvent.click(launcher)
    expect(screen.getByRole('dialog')).toBeTruthy()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(launcher))
  })

  it('retries staff intake through the global mutation guard after an injection blocks it', async () => {
    mockTriggerMutationEvent.mockResolvedValueOnce({ ok: false, message: 'Intake is blocked' })
    mockApiCallOrThrow.mockResolvedValueOnce({ ok: true, result: { id: 'request-id' } })
    apiCallMock.mockResolvedValueOnce({ ok: true, result: { items: [], total: 0 } })

    render(
      <PrivacyRequestInboxClient
        initialItems={[]}
        initialTotal={0}
        pageSize={20}
        canIntake
        capabilities={{
          available: true,
          actions: { export: true, anonymize: true, hard_delete: true },
          requireTwoPersonErasureApproval: false,
        }}
        scopeLabel="organization"
      />,
    )

    fireEvent.click(screen.getByTestId('privacy-record-request-btn'))
    fireEvent.change(screen.getByTestId('privacy-intake-controller-ref'), { target: { value: 'TICKET-001' } })
    fireEvent.click(screen.getByTestId('privacy-intake-submit'))
    await waitFor(() => expect(screen.getByText('Intake is blocked')).toBeTruthy())
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()

    expect(mockTriggerMutationEvent).toHaveBeenCalledWith(
      'onBeforeSave',
      { requestedRight: 'access_export' },
      expect.objectContaining({ entityId: 'privacy:privacy_request', operation: 'create', retryLastMutation: expect.any(Function) }),
    )
    const { retryLastMutation } = mockTriggerMutationEvent.mock.calls[0][2]
    await act(async () => { expect(await retryLastMutation()).toBe(true) })

    expect(mockApiCallOrThrow).toHaveBeenCalledTimes(1)
    expect(mockApiCallOrThrow).toHaveBeenCalledWith('/api/privacy/requests', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ requestedRight: 'access_export', controllerReference: 'TICKET-001' }),
    }), expect.anything())
    expect(mockTriggerMutationEvent).toHaveBeenCalledWith('onAfterSave', expect.anything(), expect.anything())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('PrivacyRequestConfirmDialog disables submit until exact phrase is entered and shows independent approval notice', () => {
    const onCancel = jest.fn()
    const onConfirm = jest.fn()
    render(
      <PrivacyRequestConfirmDialog
        open
        action="hard_delete"
        subjectLabel="customers:person:abc"
        phrase="CONFIRM PERMANENT ERASURE"
        expiresAt={new Date(Date.now() + 60_000).toISOString()}
        requiresIndependentApproval
        submitting={false}
        error={null}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    )

    expect(screen.getByText(/Independent second-operator approval/i)).toBeTruthy()
    const submitBtn = screen.getByTestId('privacy-confirm-submit') as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)

    const input = screen.getByTestId('privacy-confirm-input')
    fireEvent.change(input, { target: { value: 'CONFIRM EXPORT' } })
    expect(submitBtn.disabled).toBe(true)

    fireEvent.change(input, { target: { value: 'CONFIRM PERMANENT ERASURE' } })
    expect(submitBtn.disabled).toBe(false)

    fireEvent.click(submitBtn)
    expect(onConfirm).toHaveBeenCalledWith('CONFIRM PERMANENT ERASURE')
  })

  it('PortalPrivacyRequestClient submits removal request, reuses idempotency key on retry, and focuses receipt', async () => {
    apiCallMock
      .mockResolvedValueOnce({ ok: false, result: { error: 'Temporary error' } })
      .mockResolvedValueOnce({
        ok: true,
        result: {
          receipt: 'PRV-PORT-1111-2222',
          receivedAt: '2026-12-10T10:00:00.000Z',
          status: 'received',
        },
      })

    render(
      <PortalPrivacyRequestClient
        orgSlug="acme"
        organizationName="Acme Corp"
        privacyContactEmail="privacy@acme.example"
        initialReceipt={null}
      />,
    )

    expect(screen.getByTestId('portal-privacy-contact').textContent).toContain('privacy@acme.example')

    fireEvent.click(screen.getByTestId('portal-privacy-submit'))
    await waitFor(() => expect(screen.getByTestId('portal-privacy-retry')).toBeTruthy())

    fireEvent.click(screen.getByTestId('portal-privacy-retry'))
    await waitFor(() => expect(screen.getByTestId('portal-privacy-receipt-code').textContent).toBe('PRV-PORT-1111-2222'))

    expect(apiCallMock).toHaveBeenCalledTimes(2)
    const firstKey = (apiCallMock.mock.calls[0][1] as { headers: Record<string, string> }).headers['Idempotency-Key']
    const secondKey = (apiCallMock.mock.calls[1][1] as { headers: Record<string, string> }).headers['Idempotency-Key']
    expect(firstKey).toBeTruthy()
    expect(secondKey).toBe(firstKey)
    expect(document.activeElement).toBe(screen.getByTestId('portal-privacy-receipt'))
  })

  it('PortalPrivacyRequestClient allows submitting a new removal request when prior request is closed', () => {
    render(
      <PortalPrivacyRequestClient
        orgSlug="acme"
        organizationName="Acme Corp"
        privacyContactEmail="privacy@acme.example"
        initialReceipt={{
          receipt: 'PRV-OLD0-1111-2222',
          receivedAt: '2026-11-10T10:00:00.000Z',
          status: 'closed',
        }}
      />,
    )
    expect(screen.getByTestId('portal-privacy-submit')).toBeTruthy()
    expect(screen.getByTestId('portal-privacy-previous-receipts').textContent).toContain('PRV-OLD0-1111-2222')
  })

  it('PrivacyRequestConfirmDialog disables submit when expired and resets typed phrase on phrase revision', () => {
    const onCancel = jest.fn()
    const onConfirm = jest.fn()
    const { rerender } = render(
      <PrivacyRequestConfirmDialog
        open
        action="export"
        subjectLabel="customers:person:abc"
        phrase="CONFIRM EXPORT"
        expiresAt={new Date(Date.now() + 60_000).toISOString()}
        requiresIndependentApproval={false}
        submitting={false}
        error={null}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    )
    const input = screen.getByTestId('privacy-confirm-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'CONFIRM EXPORT' } })
    expect((screen.getByTestId('privacy-confirm-submit') as HTMLButtonElement).disabled).toBe(false)

    // Plan revision changes phrase -> input resets and submit disables
    rerender(
      <PrivacyRequestConfirmDialog
        open
        action="anonymize"
        subjectLabel="customers:person:abc"
        phrase="CONFIRM ANONYMIZE"
        expiresAt={new Date(Date.now() - 1000).toISOString()}
        requiresIndependentApproval={false}
        submitting={false}
        error={null}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    )
    expect((screen.getByTestId('privacy-confirm-input') as HTMLInputElement).value).toBe('')
    expect((screen.getByTestId('privacy-confirm-submit') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('privacy-confirm-expired')).toBeTruthy()
  })

  it.each([true, false])('honors the linked run retryable flag %s for incomplete runs', (retryable) => {
    render(
      <PrivacyRequestDetailClient
        initialDetail={{
          id: '00000000-0000-4000-8000-000000000100',
          receipt: 'PRV-DET1-2222-3333',
          tenantId: '00000000-0000-4000-8000-000000000001',
          organizationId: '00000000-0000-4000-8000-000000000002',
          requestedRight: 'access_export',
          source: 'staff_ui',
          identityAssuranceState: 'staff_verified',
          state: 'attention_required',
          subjectLabel: 'customers:person:p-1',
          hasVerifiedSubject: true,
          hasControllerReference: false,
          linkedRunId: '00000000-0000-4000-8000-000000000200',
          linkedRunStatus: 'incomplete',
          linkedRunAction: 'export',
          appliedDestructiveEffect: false,
          disposition: null,
          receivedAt: '2026-12-10T10:00:00.000Z',
          reviewTargetAt: '2027-01-09T10:00:00.000Z',
          createdAt: '2026-12-10T10:00:00.000Z',
          updatedAt: '2026-12-10T10:00:00.000Z',
          closedAt: null,
          responseRecordedAt: null,
          nextAction: 'retry_run',
          requesterActorKind: 'external',
          recorderActorKind: 'staff',
          recordedByUserId: '00000000-0000-4000-8000-000000000099',
          approvedByUserId: null,
          candidateSubject: null,
          verifiedSubject: { kind: 'customers:person', id: 'p-1' },
          verificationMethod: 'controller_attestation',
          verifiedByUserId: '00000000-0000-4000-8000-000000000099',
          verifiedAt: '2026-12-10T10:05:00.000Z',
          closedByUserId: null,
          evidenceScrubbedAt: null,
          retentionExpiresAt: null,
          activeActionId: null,
          linkedRun: {
            runId: '00000000-0000-4000-8000-000000000200',
            kind: 'subject',
            action: 'export',
            status: 'incomplete',
            tenantId: '00000000-0000-4000-8000-000000000001',
            organizationId: '00000000-0000-4000-8000-000000000002',
            originKey: null,
            progressJobId: null,
            requiresIndependentApproval: false,
            appliedEffects: true,
            archiveExpired: false,
            retentionExpiresAt: null,
            createdAt: '2026-12-10T10:05:00.000Z',
            finishedAt: '2026-12-10T10:06:00.000Z',
            errorCode: null,
            retryable,
          },
          actions: [],
          events: [],
        }}
        capabilities={{ available: true, actions: { export: true, anonymize: false, hard_delete: false }, requireTwoPersonErasureApproval: false }}
        permissions={{ canReview: true, canViewEvidence: true, canExecute: true }}
      />,
    )
    expect(screen.getByTestId('privacy-detail-scope').textContent).toContain('Organization scope')
    expect(Boolean(screen.queryByTestId('privacy-retry-run-btn'))).toBe(retryable)
    expect((screen.getByTestId('privacy-close-submit') as HTMLButtonElement).disabled).toBe(true)
  })

  it('rejects unsafe contact URLs and guards closure after an export expires', async () => {
    const { unmount } = render(
      <PortalPrivacyRequestClient
        orgSlug="acme"
        organizationName="Acme Corp"
        privacyContactEmail={null}
        privacyContactUrl="javascript:alert(1)"
        initialReceipt={null}
      />,
    )
    expect(screen.queryByRole('link', { name: 'Privacy notice' })).toBeNull()
    unmount()

    render(
      <PrivacyRequestDetailClient
        initialDetail={{
          id: '00000000-0000-4000-8000-000000000101',
          receipt: 'PRV-EXP1-2222-3333',
          tenantId: '00000000-0000-4000-8000-000000000001',
          organizationId: '00000000-0000-4000-8000-000000000002',
          requestedRight: 'access_export',
          source: 'staff_ui',
          identityAssuranceState: 'staff_verified',
          state: 'in_review',
          subjectLabel: 'customers:person:p-1',
          hasVerifiedSubject: true,
          hasControllerReference: false,
          linkedRunId: '00000000-0000-4000-8000-000000000201',
          linkedRunStatus: 'completed',
          linkedRunAction: 'export',
          appliedDestructiveEffect: false,
          disposition: null,
          receivedAt: '2026-12-10T10:00:00.000Z',
          reviewTargetAt: '2027-01-09T10:00:00.000Z',
          createdAt: '2026-12-10T10:00:00.000Z',
          updatedAt: '2026-12-10T10:00:00.000Z',
          closedAt: null,
          responseRecordedAt: null,
          nextAction: 'review_action',
          requesterActorKind: 'external',
          recorderActorKind: 'staff',
          recordedByUserId: '00000000-0000-4000-8000-000000000099',
          approvedByUserId: null,
          candidateSubject: null,
          verifiedSubject: { kind: 'customers:person', id: 'p-1' },
          verificationMethod: 'controller_attestation',
          verifiedByUserId: '00000000-0000-4000-8000-000000000099',
          verifiedAt: '2026-12-10T10:05:00.000Z',
          closedByUserId: null,
          evidenceScrubbedAt: null,
          retentionExpiresAt: null,
          activeActionId: null,
          linkedRun: {
            runId: '00000000-0000-4000-8000-000000000201',
            kind: 'subject',
            action: 'export',
            status: 'completed',
            tenantId: '00000000-0000-4000-8000-000000000001',
            organizationId: '00000000-0000-4000-8000-000000000002',
            originKey: 'privacy:1:1',
            progressJobId: null,
            requiresIndependentApproval: false,
            appliedEffects: true,
            archiveExpired: true,
            retentionExpiresAt: null,
            createdAt: '2026-12-10T10:05:00.000Z',
            finishedAt: '2026-12-10T10:06:00.000Z',
            errorCode: null,
            retryable: false,
          },
          actions: [
            {
              id: '00000000-0000-4000-8000-000000000301',
              attemptId: '00000000-0000-4000-8000-000000000401',
              action: 'export',
              confirmationState: 'completed',
              linkedRunId: '00000000-0000-4000-8000-000000000201',
              linkedRunStatus: 'completed',
              requiresIndependentApproval: false,
              appliedEffects: true,
              deliveryExpiredAt: '2026-12-11T00:00:00.000Z',
              lastErrorCode: null,
              createdAt: '2026-12-10T10:05:00.000Z',
              confirmedAt: '2026-12-10T10:05:10.000Z',
              expiresAt: '2026-12-10T10:20:00.000Z',
            },
          ],
          events: [],
        }}
        capabilities={{ available: true, actions: { export: true, anonymize: false, hard_delete: false }, requireTwoPersonErasureApproval: false }}
        permissions={{ canReview: true, canViewEvidence: true, canExecute: true }}
      />,
    )
    expect(screen.queryByTestId('privacy-record-response-btn')).toBeNull()
    expect(screen.queryByTestId('privacy-delivery-expired-btn')).toBeNull()
    const closeButton = screen.getByTestId('privacy-close-submit') as HTMLButtonElement
    expect(closeButton.disabled).toBe(false)
    mockTriggerMutationEvent.mockResolvedValueOnce({ ok: false, message: 'Case is locked' })
    fireEvent.click(closeButton)
    await waitFor(() => expect(screen.getByTestId('privacy-detail-error').textContent).toContain('Case is locked'))
    expect(mockApiCallOrThrow).not.toHaveBeenCalled()

    expect(mockTriggerMutationEvent).toHaveBeenCalledWith(
      'onBeforeSave',
      { action: 'close' },
      expect.objectContaining({
        resourceKind: 'privacy.request',
        resourceId: '00000000-0000-4000-8000-000000000101',
        retryLastMutation: expect.any(Function),
      }),
    )
    mockTriggerMutationEvent.mockResolvedValueOnce({ ok: true, requestHeaders: { 'x-mutation-guard': 'verified' } })
    mockApiCallOrThrow.mockRejectedValueOnce(new Error('Case changed'))
    const { retryLastMutation } = mockTriggerMutationEvent.mock.calls[0][2]
    await act(async () => { expect(await retryLastMutation()).toBe(false) })

    expect(mockApiCallOrThrow).toHaveBeenCalledWith(
      '/api/privacy/requests/00000000-0000-4000-8000-000000000101/close',
      expect.objectContaining({ method: 'POST' }),
      expect.objectContaining({ inheritScopedHeaders: false }),
    )
    const requestHeaders = mockApiCallOrThrow.mock.calls[0][1].headers as Headers
    expect(requestHeaders.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe('2026-12-10T10:00:00.000Z')
    expect(requestHeaders.get('x-mutation-guard')).toBe('verified')
  })
})
