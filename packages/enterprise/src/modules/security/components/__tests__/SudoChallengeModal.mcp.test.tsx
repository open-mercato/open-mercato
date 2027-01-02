/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { sudoChallengePrepareSchema, sudoChallengeVerifySchema } from '../../data/validators'
import { componentOverrides } from '../../widgets/components'
import en from '../../i18n/en.json'
import SudoChallengeModal, { type PendingSudoChallenge } from '../SudoChallengeModal'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: jest.fn(),
  readApiResultOrThrow: jest.fn(),
}))

jest.mock('../mfa-ui-registry', () => {
  const React = jest.requireActual<typeof import('react')>('react')
  return {
    useProviderChallengeComponent: () => function ProviderChallengeFixture({ method, loading, onVerify }: {
      method: { type: string }
      loading: boolean
      onVerify: (payload: Record<string, unknown>) => Promise<void>
    }) {
      const payload = method.type === 'passkey'
        ? { credential: { id: 'fixture-credential', response: { clientDataJSON: 'fixture-client-data' } } }
        : { code: '123456' }
      return React.createElement('button', {
        disabled: loading,
        onClick: () => { void onVerify(payload) },
      }, 'Submit provider proof')
    },
  }
})

const sessionId = '2712bb21-53bf-4d34-a397-f0e403645976'
const targetIdentifier = 'api_keys.create'
const verification = { sudoToken: 'sudo_verified', expiresAt: '2099-01-01T00:00:00.000Z' }

beforeEach(() => { jest.mocked(readApiResultOrThrow).mockReset() })

it('registers the MCP step-up host with the established provider-aware sudo modal', () => {
  const override = componentOverrides.find((entry) => entry.target.componentId === 'section:ai_assistant.mcp-key.sudo-challenge')
  expect(override && 'replacement' in override && override.replacement).toBe(SudoChallengeModal)
})

it.each(['totp', 'otp_email', 'passkey'])('prepares %s and submits its provider payload against the real sudo schemas', async (methodType) => {
  const apiMock = jest.mocked(readApiResultOrThrow)
  apiMock.mockImplementation(async (path, init) => {
    const body: unknown = JSON.parse(String(init?.body))
    if (path === '/api/security/sudo/prepare') {
      expect(sudoChallengePrepareSchema.parse(body)).toEqual({ sessionId, methodType })
      return { clientData: { challenge: 'fixture-provider-challenge' } } as never
    }
    expect(path).toBe('/api/security/sudo/verify')
    expect(sudoChallengeVerifySchema.parse(body)).toEqual({
      sessionId,
      targetIdentifier,
      methodType,
      payload: methodType === 'passkey'
        ? { credential: { id: 'fixture-credential', response: { clientDataJSON: 'fixture-client-data' } } }
        : { code: '123456' },
    })
    return verification as never
  })
  const onResolve = jest.fn()
  const challenge: PendingSudoChallenge = {
    sessionId,
    targetIdentifier,
    method: 'mfa',
    availableMfaMethods: [{ type: methodType, label: methodType, icon: 'Shield' }],
  }
  renderWithProviders(<SudoChallengeModal open challenge={challenge} onResolve={onResolve} />, { dict: en })
  await waitFor(() => {
    expect((screen.getByRole('button', { name: 'Submit provider proof' }) as HTMLButtonElement).disabled).toBe(false)
  })
  const submit = screen.getByRole('button', { name: 'Submit provider proof' })
  expect(apiMock).toHaveBeenCalledTimes(1)
  await act(async () => { fireEvent.click(submit) })
  expect(apiMock).toHaveBeenCalledTimes(2)
  expect(onResolve).toHaveBeenCalledWith(verification)
})

it('keeps the challenge open when provider preparation fails', async () => {
  jest.mocked(readApiResultOrThrow).mockRejectedValue(new Error('Preparation refused'))
  const onResolve = jest.fn()
  renderWithProviders(<SudoChallengeModal open challenge={{
    sessionId,
    targetIdentifier,
    method: 'mfa',
    availableMfaMethods: [{ type: 'otp_email', label: 'Email OTP', icon: 'Mail' }],
  }} onResolve={onResolve} />, { dict: en })
  await screen.findByText('Preparation refused')
  expect(onResolve).not.toHaveBeenCalled()
})
