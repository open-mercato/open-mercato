/** @jest-environment jsdom */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import OtpEmailProviderDetails from '../OtpEmailProviderDetails'

import pl from '../../i18n/pl.json'

const mutate = jest.fn()
jest.mock('../hooks/useMfaMutation', () => ({ useMfaMutation: () => mutate }))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))

beforeEach(() => {
  mutate.mockReset()
})

test('Email OTP UI waits for the emailed code before confirming enrollment', async () => {
  mutate.mockResolvedValueOnce({ setupId: 'pending', clientData: {} }).mockResolvedValueOnce({ ok: true })
  const onMethodsChanged = jest.fn()
  render(<I18nProvider locale="en" dict={{}}><OtpEmailProviderDetails onMethodsChanged={onMethodsChanged} /></I18nProvider>)
  fireEvent.click(screen.getByRole('button', { name: 'Enable email OTP' }))
  const codeInput = await screen.findByLabelText('security.login.mfaChallenge.otpEmail.codeLabel')
  expect(mutate).toHaveBeenCalledTimes(1)
  expect(onMethodsChanged).not.toHaveBeenCalled()
  fireEvent.change(codeInput, { target: { value: '123456' } })
  fireEvent.click(screen.getByRole('button', { name: 'security.profile.mfa.generic.confirm' }))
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
  fireEvent.click(screen.getByRole('button', { name: 'Enable email OTP' }))
  expect(await screen.findByText('Failed to process the MFA request.')).toBeVisible()
})

test('wrong code keeps the setup form open for retry and Cancel clears both the error and code', async () => {
  const polishDict: Record<string, string> = {
    ...pl,
    'ui.actions.cancel': 'Anuluj',
  }
  mutate
    .mockResolvedValueOnce({ setupId: 'pending-1', clientData: {} })
    .mockRejectedValueOnce(Object.assign(new Error(pl['security.api.errors.invalidMfaVerificationCode']), { status: 400 }))
    .mockResolvedValueOnce({ setupId: 'pending-2', clientData: {} })

  render(
    <I18nProvider locale="pl" dict={polishDict}>
      <OtpEmailProviderDetails />
    </I18nProvider>,
  )

  fireEvent.click(screen.getByRole('button', { name: pl['security.profile.mfa.providers.setupOtpEmail'] }))
  const codeInput = await screen.findByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])
  fireEvent.change(codeInput, { target: { value: '000000' } })
  fireEvent.click(screen.getByRole('button', { name: pl['security.profile.mfa.generic.confirm'] }))

  expect(await screen.findByText(pl['security.api.errors.invalidMfaVerificationCode'])).toBeVisible()
  expect(screen.getByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])).toBeVisible()

  fireEvent.click(screen.getByRole('button', { name: 'Anuluj' }))
  expect(screen.queryByText(pl['security.api.errors.invalidMfaVerificationCode'])).not.toBeInTheDocument()
  expect(screen.queryByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])).not.toBeInTheDocument()

  // Re-enabling starts with an empty code field
  fireEvent.click(screen.getByRole('button', { name: pl['security.profile.mfa.providers.setupOtpEmail'] }))
  const reopenedInput = await screen.findByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])
  expect(reopenedInput).toHaveValue('')
})

test('Escape clears the error and closes the Email OTP setup form', async () => {
  const polishDict: Record<string, string> = {
    ...pl,
    'ui.actions.cancel': 'Anuluj',
  }
  mutate
    .mockResolvedValueOnce({ setupId: 'pending-1', clientData: {} })
    .mockRejectedValueOnce(Object.assign(new Error(pl['security.api.errors.invalidMfaVerificationCode']), { status: 400 }))

  render(
    <I18nProvider locale="pl" dict={polishDict}>
      <OtpEmailProviderDetails />
    </I18nProvider>,
  )

  fireEvent.click(screen.getByRole('button', { name: pl['security.profile.mfa.providers.setupOtpEmail'] }))
  const codeInput = await screen.findByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])
  fireEvent.change(codeInput, { target: { value: '000000' } })
  fireEvent.click(screen.getByRole('button', { name: pl['security.profile.mfa.generic.confirm'] }))

  expect(await screen.findByText(pl['security.api.errors.invalidMfaVerificationCode'])).toBeVisible()

  fireEvent.keyDown(codeInput, { key: 'Escape' })
  expect(screen.queryByText(pl['security.api.errors.invalidMfaVerificationCode'])).not.toBeInTheDocument()
  expect(screen.queryByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])).not.toBeInTheDocument()
})

test('exhausted attempts error closes the dead setup form and allows requesting a new code', async () => {
  const polishDict: Record<string, string> = {
    ...pl,
    'ui.actions.cancel': 'Anuluj',
  }
  mutate
    .mockResolvedValueOnce({ setupId: 'pending-1', clientData: {} })
    .mockRejectedValueOnce(Object.assign(
      new Error(pl['security.api.errors.emailOtpSetupAttemptsExhausted']),
      { status: 429, code: 'email_otp_setup_attempts_exhausted' },
    ))
    .mockResolvedValueOnce({ setupId: 'pending-2', clientData: {} })

  render(
    <I18nProvider locale="pl" dict={polishDict}>
      <OtpEmailProviderDetails />
    </I18nProvider>,
  )

  const enableButton = screen.getByRole('button', { name: pl['security.profile.mfa.providers.setupOtpEmail'] })
  fireEvent.click(enableButton)
  const codeInput = await screen.findByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])
  fireEvent.change(codeInput, { target: { value: '000000' } })
  fireEvent.click(screen.getByRole('button', { name: pl['security.profile.mfa.generic.confirm'] }))

  expect(await screen.findByText(pl['security.api.errors.emailOtpSetupAttemptsExhausted'])).toBeVisible()
  expect(screen.queryByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])).not.toBeInTheDocument()
  expect(enableButton).toBeEnabled()

  fireEvent.click(enableButton)
  expect(await screen.findByLabelText(pl['security.login.mfaChallenge.otpEmail.codeLabel'])).toHaveValue('')
  expect(screen.queryByText(pl['security.api.errors.emailOtpSetupAttemptsExhausted'])).not.toBeInTheDocument()
})
