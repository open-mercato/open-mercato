/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { FormActionButtons } from '../FormActionButtons'

jest.mock('next/link', () => {
  const React = require('react')
  return React.forwardRef(
    ({ children, href, ...rest }: { children: React.ReactNode; href?: string }, ref: React.ForwardedRef<HTMLAnchorElement>) => (
      <a href={typeof href === 'string' ? href : href?.toString?.()} ref={ref} {...rest}>
        {children}
      </a>
    ),
  )
})

describe('FormActionButtons submit aria-describedby', () => {
  it('forwards ariaDescribedBy to the submit button', () => {
    renderWithProviders(
      <FormActionButtons submit={{ formId: 'f1', label: 'Merge', disabled: true, ariaDescribedBy: 'entity-merge-requirements' }} />,
    )
    const button = screen.getByRole('button', { name: 'Merge' })
    expect(button).toHaveAttribute('type', 'submit')
    expect(button).toHaveAttribute('form', 'f1')
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-describedby', 'entity-merge-requirements')
  })

  it("forwards the standard 'aria-describedby' alias to the submit button", () => {
    renderWithProviders(<FormActionButtons submit={{ label: 'Merge', 'aria-describedby': 'hint-a hint-b' }} />)
    expect(screen.getByRole('button', { name: 'Merge' })).toHaveAttribute('aria-describedby', 'hint-a hint-b')
  })

  it("prefers the standard 'aria-describedby' alias over ariaDescribedBy", () => {
    renderWithProviders(
      <FormActionButtons submit={{ label: 'Merge', ariaDescribedBy: 'camel', 'aria-describedby': 'standard' }} />,
    )
    expect(screen.getByRole('button', { name: 'Merge' })).toHaveAttribute('aria-describedby', 'standard')
  })

  it('omits aria-describedby when neither prop is provided', () => {
    renderWithProviders(<FormActionButtons submit={{ label: 'Merge' }} />)
    expect(screen.getByRole('button', { name: 'Merge' })).not.toHaveAttribute('aria-describedby')
  })

  it('omits aria-describedby when it is undefined (unblocked state)', () => {
    renderWithProviders(<FormActionButtons submit={{ label: 'Merge', ariaDescribedBy: undefined }} />)
    expect(screen.getByRole('button', { name: 'Merge' })).not.toHaveAttribute('aria-describedby')
  })

  it('keeps aria-describedby on the submit button while pending', () => {
    renderWithProviders(<FormActionButtons submit={{ label: 'Merge', pendingLabel: 'Merging', pending: true, ariaDescribedBy: 'why' }} />)
    const button = screen.getByRole('button', { name: 'Merging' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('aria-describedby', 'why')
  })
})
