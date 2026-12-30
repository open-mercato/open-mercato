/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import LoginTokenSwitchAccountPage from '../switch-account'

jest.mock('@open-mercato/shared/lib/i18n/context', () => ({
  useT: () => (_key: string, fallback?: string) => fallback ?? _key,
}))

jest.mock('next/link', () => {
  const ReactLib = require('react')
  return ReactLib.forwardRef(({ children, href, ...rest }: any, ref: React.ForwardedRef<HTMLAnchorElement>) => (
    <a href={typeof href === 'string' ? href : href?.toString?.()} ref={ref} {...rest}>
      {children}
    </a>
  ))
})

const RAW_TOKEN = 'a'.repeat(64)

describe('LoginTokenSwitchAccountPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/login/switch-account')
  })

  it('survives React StrictMode double-effect and renders confirmation form', async () => {
    window.history.replaceState(null, '', `/login/switch-account#token=${RAW_TOKEN}&confirm=1&redirect=%2Fbackend`)

    render(
      <React.StrictMode>
        <LoginTokenSwitchAccountPage />
      </React.StrictMode>,
    )

    await waitFor(() => {
      expect(screen.getByTestId('login-token-switch-form')).toBeInTheDocument()
    })
    expect(window.location.hash).toBe('')
    expect(screen.getByRole('button', { name: 'Continue as the other user' })).toBeInTheDocument()
  })

  it('auto-submits exactly once under React StrictMode when confirm is false', async () => {
    window.history.replaceState(null, '', `/login/switch-account#token=${RAW_TOKEN}&redirect=%2Fbackend`)
    const submitSpy = jest.spyOn(HTMLFormElement.prototype, 'submit').mockImplementation(() => {})
    try {
      render(
        <React.StrictMode>
          <LoginTokenSwitchAccountPage />
        </React.StrictMode>,
      )

      await waitFor(() => {
        expect(submitSpy).toHaveBeenCalledTimes(1)
      })
      expect(window.location.hash).toBe('')
    } finally {
      submitSpy.mockRestore()
    }
  })
})
