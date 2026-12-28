/** @jest-environment jsdom */
import * as React from 'react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { fireEvent, render, screen } from '@testing-library/react'
import { ContextHelp } from '../ContextHelp'

describe('ContextHelp', () => {
  it('allows long titles to wrap without pushing the toggle label out of the button', () => {
    render(
      <I18nProvider locale="en" dict={{}}>
        <ContextHelp title="Customize system entities with custom fields">
          <p>Details</p>
        </ContextHelp>
      </I18nProvider>,
    )

    const button = screen.getByRole('button')
    const title = screen.getByText('Customize system entities with custom fields')
    const toggle = screen.getByText('Show')

    expect(button).toHaveClass('whitespace-normal', 'h-auto', 'min-h-9')
    expect(button).not.toHaveClass('whitespace-nowrap')
    expect(title).toHaveClass('min-w-0', 'flex-1')
    expect(toggle).toHaveClass('ml-auto', 'shrink-0')

    fireEvent.click(button)
    expect(screen.getByText('Hide')).toBeInTheDocument()
    expect(screen.getByText('Details')).toBeInTheDocument()
  })
})
