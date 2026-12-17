/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { getPasswordPolicy, getPasswordRequirements, validatePassword } from '@open-mercato/shared/lib/auth/passwordPolicy'
import { PasswordStrengthStatus } from '../PasswordStrengthStatus'

function renderStatus(password: string) {
  const passwordPolicy = getPasswordPolicy()
  return render(
    <I18nProvider locale="en" dict={{}}>
      <PasswordStrengthStatus
        hasInput={password.length > 0}
        passwordPolicy={passwordPolicy}
        passwordRequirements={getPasswordRequirements(passwordPolicy)}
        passwordValidation={validatePassword(password, passwordPolicy)}
      />
    </I18nProvider>,
  )
}

function requirementRow(text: string | RegExp): HTMLElement {
  const row = screen.getByText(text).closest('li')
  if (!row) throw new Error('[internal] requirement row not found')
  return row
}

describe('PasswordStrengthStatus', () => {
  it('lists every requirement, with the length limit last, before anything is typed', () => {
    renderStatus('')

    expect(screen.getByText('Must contain:')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Password strength' })).toHaveAttribute('aria-valuenow', '0')
    const rows = screen.getAllByRole('listitem').map((row) => row.textContent)
    expect(rows).toHaveLength(5)
    expect(rows[0]).toContain('At least 12 characters')
    expect(rows[4]).toContain('Up to 72 characters')
    expect(screen.getAllByRole('listitem').every((row) => row.dataset.met === 'false')).toBe(true)
  })

  it('reports a weak password and marks what it already contains', () => {
    renderStatus('abc1')

    expect(screen.getByText('Weak password. Must contain:')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Password strength' })).toHaveAttribute('aria-valuenow', '1')
    expect(requirementRow('One number')).toHaveAttribute('data-met', 'true')
    expect(requirementRow('At least 12 characters')).toHaveAttribute('data-met', 'false')
    expect(requirementRow('One uppercase letter')).toHaveAttribute('data-met', 'false')
  })

  it('reports a moderate password once most requirements are met', () => {
    renderStatus('Abc1')

    expect(screen.getByText('Moderate password. Must contain:')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Password strength' })).toHaveAttribute('aria-valuenow', '2')
  })

  it('reports a strong password with every requirement met and no hardcoded palette classes', () => {
    const { container } = renderStatus('Changed2@Secure')

    expect(screen.getByText('Strong password. Contains:')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Password strength' })).toHaveAttribute('aria-valuenow', '3')
    expect(screen.getAllByRole('listitem').every((row) => row.dataset.met === 'true')).toBe(true)
    expect(container.innerHTML).not.toMatch(/(text|bg)-(green|red)-\d+/)
  })

  it('drops to weak and marks the length limit when the password is too long', () => {
    renderStatus(`Aa1!${'ż'.repeat(40)}`)

    expect(screen.getByText('Weak password. Must contain:')).toBeInTheDocument()
    expect(requirementRow(/Up to 72 characters/)).toHaveAttribute('data-met', 'false')
  })
})
