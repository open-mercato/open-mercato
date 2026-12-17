/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import en from '@open-mercato/enterprise/modules/security/i18n/en.json'
import OtpEmailProviderDetails from '../OtpEmailProviderDetails'
import PasskeyProviderDetails from '../PasskeyProviderDetails'
import RecoveryCodesProviderDetails from '../RecoveryCodesProviderDetails'
import TotpProviderDetails from '../TotpProviderDetails'
import TotpProviderListItem from '../mfa-provider-list-items/TotpProviderListItem'
import type { MfaMethod, MfaProvider } from '../../types'

const mockMutateMfa = jest.fn()
const mockStableMutateMfa = (...args: unknown[]) => mockMutateMfa(...args)
const mockConfirm = jest.fn()
const mockRegenerateRecoveryCodes = jest.fn()
let mockRecoveryCodes: string[] = []

jest.mock('next/navigation.js', () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }) }))
jest.mock('next/image', () => ({
  __esModule: true,
  default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} />,
}))
jest.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => true,
  startRegistration: jest.fn(),
}))
jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({ flash: jest.fn() }))
jest.mock('../hooks/useMfaMutation', () => ({
  useMfaMutation: () => mockStableMutateMfa,
}))
jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({ confirm: mockConfirm, ConfirmDialogElement: null }),
}))
jest.mock('../hooks/useMfaStatus', () => ({
  useMfaStatus: () => ({
    saving: false,
    recoveryCodes: mockRecoveryCodes,
    regenerateRecoveryCodes: mockRegenerateRecoveryCodes,
  }),
}))

function buildMethod(type: string, overrides: Partial<MfaMethod> = {}): MfaMethod {
  const recently = new Date(Date.now() - 20_000).toISOString()
  return {
    id: `${type}-method`,
    type,
    label: null,
    providerMetadata: null,
    lastUsedAt: null,
    createdAt: recently,
    ...overrides,
  }
}

function renderEnglish(element: React.ReactElement) {
  return render(
    <I18nProvider locale="en" dict={en}>
      {element}
    </I18nProvider>,
  )
}

beforeEach(() => {
  mockMutateMfa.mockReset()
  mockConfirm.mockReset()
  mockRegenerateRecoveryCodes.mockReset()
  mockRecoveryCodes = []
})

describe('MFA method list row', () => {
  const provider: MfaProvider = { type: 'totp', label: 'Authenticator App', icon: 'Smartphone', allowMultiple: false }

  it('shows the method name with its state and opens the method', () => {
    const onClick = jest.fn()
    const { rerender } = renderEnglish(
      <TotpProviderListItem provider={provider} configuredCount={0} onClick={onClick} />,
    )
    const row = screen.getByRole('button', { name: /Authenticator app/ })
    expect(row).toHaveTextContent('Not set up')
    fireEvent.click(row)
    expect(onClick).toHaveBeenCalledTimes(1)

    rerender(
      <I18nProvider locale="en" dict={en}>
        <TotpProviderListItem provider={provider} configuredCount={1} onClick={onClick} />
      </I18nProvider>,
    )
    expect(screen.getByRole('button', { name: /Authenticator app/ })).toHaveTextContent('Enabled')
  })
})

describe('authenticator app screen', () => {
  it('turns the method on with the six-digit code', async () => {
    mockMutateMfa.mockResolvedValueOnce({
      setupId: 'setup-1',
      clientData: { secret: 'JBSWY3DPEHPK3PXP', qrDataUrl: 'data:image/png;base64,AAAA' },
    })
    mockMutateMfa.mockResolvedValueOnce({ ok: true })
    const onMethodsChanged = jest.fn().mockResolvedValue(undefined)

    renderEnglish(<TotpProviderDetails methods={[]} onMethodsChanged={onMethodsChanged} />)

    await screen.findByRole('img', { name: 'TOTP QR code' })
    const submit = screen.getByRole('button', { name: 'Turn on' })
    expect(submit).toBeDisabled()

    const cells = screen.getAllByRole('textbox')
    expect(cells).toHaveLength(6)
    '123456'.split('').forEach((digit, index) => {
      fireEvent.change(cells[index], { target: { value: digit } })
    })
    expect(submit).toBeEnabled()
    fireEvent.click(submit)

    await waitFor(() => expect(onMethodsChanged).toHaveBeenCalledTimes(1))
    const [, confirmInit] = mockMutateMfa.mock.calls[1] as [string, { method: string; body: string }]
    expect(confirmInit.method).toBe('PUT')
    expect(JSON.parse(confirmInit.body)).toEqual({ setupId: 'setup-1', payload: { code: '123456' } })
  })

  it('reveals the setup key on request', async () => {
    mockMutateMfa.mockResolvedValueOnce({
      setupId: 'setup-1',
      clientData: { secret: 'JBSWY3DPEHPK3PXP', qrDataUrl: 'data:image/png;base64,AAAA' },
    })

    renderEnglish(<TotpProviderDetails methods={[]} />)

    const toggle = await screen.findByRole('button', { name: 'Show setup key' })
    expect(screen.queryByText('JBSWY3DPEHPK3PXP')).not.toBeInTheDocument()
    fireEvent.click(toggle)
    expect(screen.getByText('JBSWY3DPEHPK3PXP')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Hide setup key' })).toBeInTheDocument()
  })

  it('shows the enabled method with a remove action and starts no new setup', () => {
    const method = buildMethod('totp')
    const onRemoveMethod = jest.fn()

    renderEnglish(<TotpProviderDetails methods={[method]} onRemoveMethod={onRemoveMethod} />)

    expect(screen.getByRole('heading', { name: 'Enabled' })).toBeInTheDocument()
    expect(screen.getByText('Never used')).toBeInTheDocument()
    expect(mockMutateMfa).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onRemoveMethod).toHaveBeenCalledWith(method)
  })
})

describe('security keys screen', () => {
  it('opens with the key form when no key is registered', () => {
    renderEnglish(<PasskeyProviderDetails methods={[]} />)

    expect(screen.getByRole('heading', { name: 'Not set up' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Key name' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add key' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })

  it('lists registered keys and reveals the form from the header action', () => {
    renderEnglish(
      <PasskeyProviderDetails
        methods={[
          buildMethod('passkey', { id: 'key-1', label: 'MacBook Touch ID' }),
          buildMethod('passkey', { id: 'key-2', label: 'YubiKey 5C' }),
        ]}
        onRemoveMethod={jest.fn()}
      />,
    )

    expect(screen.getByRole('heading', { name: '2 keys' })).toBeInTheDocument()
    expect(screen.getByText('MacBook Touch ID')).toBeInTheDocument()
    expect(screen.getByText('YubiKey 5C')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Key name' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Add key' }))
    expect(screen.getByRole('textbox', { name: 'Key name' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('textbox', { name: 'Key name' })).not.toBeInTheDocument()
  })
})

describe('email code screen', () => {
  it('asks for the emailed code and lets the user back out', async () => {
    mockMutateMfa.mockResolvedValueOnce({ setupId: 'setup-2' })
    const onMethodsChanged = jest.fn().mockResolvedValue(undefined)

    renderEnglish(<OtpEmailProviderDetails methods={[]} onMethodsChanged={onMethodsChanged} />)

    expect(screen.getByRole('heading', { name: 'Not set up' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }))

    expect(await screen.findByText('Enter the 6-digit code sent to your email address.')).toBeInTheDocument()
    expect(screen.getAllByRole('textbox')).toHaveLength(6)
    expect(screen.getByRole('button', { name: 'Confirm setup' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Turn on' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryAllByRole('textbox')).toHaveLength(0)
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeEnabled()
    expect(mockMutateMfa).toHaveBeenCalledTimes(1)
    expect(onMethodsChanged).not.toHaveBeenCalled()
  })

  it('shows the address of the enabled method with a remove action', () => {
    const method = buildMethod('otp_email', { providerMetadata: { email: 'anna@example.com' } })
    const onRemoveMethod = jest.fn().mockResolvedValue(undefined)

    renderEnglish(<OtpEmailProviderDetails methods={[method]} onRemoveMethod={onRemoveMethod} />)

    expect(screen.getByRole('heading', { name: 'Enabled' })).toBeInTheDocument()
    expect(screen.getByText('anna@example.com')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(onRemoveMethod).toHaveBeenCalledWith(method)
  })
})

describe('recovery codes screen', () => {
  it('keeps the old codes when the confirmation is declined', async () => {
    mockConfirm.mockResolvedValue(false)

    renderEnglish(<RecoveryCodesProviderDetails />)

    fireEvent.click(screen.getByRole('button', { name: 'Generate new codes' }))
    await waitFor(() => expect(mockConfirm).toHaveBeenCalledTimes(1))
    expect(mockConfirm.mock.calls[0][0]).toMatchObject({
      text: "When you generate new recovery codes, your old codes won't work anymore.",
    })
    expect(mockRegenerateRecoveryCodes).not.toHaveBeenCalled()
  })

  it('generates new codes once the confirmation is accepted', async () => {
    mockConfirm.mockResolvedValue(true)
    mockRegenerateRecoveryCodes.mockResolvedValue(undefined)

    renderEnglish(<RecoveryCodesProviderDetails />)

    fireEvent.click(screen.getByRole('button', { name: 'Generate new codes' }))
    await waitFor(() => expect(mockRegenerateRecoveryCodes).toHaveBeenCalledTimes(1))
  })

  it('lists freshly generated codes with the ways to save them', () => {
    mockRecoveryCodes = ['4f7k-29qd', 'x8mn-1pzr']

    renderEnglish(<RecoveryCodesProviderDetails />)

    expect(screen.getByRole('heading', { name: 'New codes' })).toBeInTheDocument()
    expect(screen.getByText('4f7k-29qd')).toBeInTheDocument()
    expect(screen.getByText('x8mn-1pzr')).toBeInTheDocument()
    expect(screen.getByText('These codes are shown only once.')).toBeInTheDocument()
    for (const name of ['Download', 'Print', 'Copy']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
  })
})
