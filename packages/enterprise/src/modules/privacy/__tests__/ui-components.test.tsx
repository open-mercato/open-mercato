/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { PrivacyRequestInboxClient } from '../backend/config/privacy/requests/components/PrivacyRequestInboxClient'
import { PrivacyRequestConfirmDialog } from '../backend/config/privacy/requests/[id]/components/PrivacyRequestConfirmDialog'
import { PortalPrivacyRequestClient } from '../frontend/[orgSlug]/portal/privacy-requests/components/PortalPrivacyRequestClient'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@open-mercato/ui/backend/DataTable', () => ({ DataTable: () => null }))

const apiCallMock = jest.fn()
jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (...args: unknown[]) => apiCallMock(...args),
}))

describe('Privacy UI client islands', () => {
  beforeEach(() => {
    jest.clearAllMocks()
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
})
