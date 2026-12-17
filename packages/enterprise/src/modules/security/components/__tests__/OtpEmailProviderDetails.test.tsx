/** @jest-environment jsdom */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import OtpEmailProviderDetails from '../OtpEmailProviderDetails'

const mutate = jest.fn()
jest.mock('../hooks/useMfaMutation', () => ({ useMfaMutation: () => mutate }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

test('Email OTP UI waits for the emailed code before confirming enrollment', async () => {
  mutate.mockResolvedValueOnce({ setupId: 'pending', clientData: {} }).mockResolvedValueOnce({ ok: true })
  const onMethodsChanged = jest.fn()
  render(<I18nProvider locale="en" dict={{}}><OtpEmailProviderDetails onMethodsChanged={onMethodsChanged} /></I18nProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))
  const codeCells = await screen.findAllByRole('textbox')
  expect(codeCells).toHaveLength(6)
  expect(mutate).toHaveBeenCalledTimes(1)
  expect(onMethodsChanged).not.toHaveBeenCalled()
  '123456'.split('').forEach((digit, index) => {
    fireEvent.change(codeCells[index], { target: { value: digit } })
  })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm setup' }))
  await waitFor(() => expect(onMethodsChanged).toHaveBeenCalledTimes(1))
  expect(mutate).toHaveBeenLastCalledWith('/api/security/mfa/provider/otp_email', expect.objectContaining({
    method: 'PUT',
    body: JSON.stringify({ setupId: 'pending', payload: { code: '123456' } }),
  }))
})

test('Email OTP setup displays a localized error for a malformed response', async () => {
  mutate.mockResolvedValueOnce({})
  render(
    <I18nProvider locale="en" dict={{ 'security.api.errors.mfaRequestFailed': 'Failed to process the MFA request.' }}>
      <OtpEmailProviderDetails />
    </I18nProvider>,
  )
  fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))
  expect(await screen.findByText('Failed to process the MFA request.')).toBeVisible()
})
