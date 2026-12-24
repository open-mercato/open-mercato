/** @jest-environment jsdom */
import * as React from 'react'
import { screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'

jest.mock('next/navigation', () => ({
  usePathname: () => '/backend/customers/people/merge',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('../../injection/InjectionSpot', () => ({
  __esModule: true,
  InjectionSpot: () => null,
}))

import { FormActionButtons } from '../FormActionButtons'
import { FormFooter } from '../FormFooter'
import { FormHeader } from '../FormHeader'

const dict = {
  'ui.forms.actions.delete': 'Delete',
  'ui.forms.actions.cancel': 'Cancel',
  'ui.forms.actions.save': 'Save',
  'ui.forms.status.saving': 'Saving...',
  'ui.navigation.back': 'Back',
}

describe('FormActionButtons submit ariaDescribedBy', () => {
  it('forwards ariaDescribedBy to the submit button and links its accessible description when disabled', () => {
    renderWithProviders(
      <>
        <div id="entity-merge-requirements">Resolve merge blockers before submitting.</div>
        <FormActionButtons
          submit={{
            formId: 'merge-form',
            label: 'Merge people',
            disabled: true,
            ariaDescribedBy: 'entity-merge-requirements',
          }}
        />
      </>,
      { dict },
    )

    const button = screen.getByRole('button', { name: 'Merge people' })
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute('form', 'merge-form')
    expect(button).toHaveAttribute('aria-describedby', 'entity-merge-requirements')
    expect(button).toHaveAccessibleDescription('Resolve merge blockers before submitting.')
  })

  it('forwards ariaDescribedBy when the submit button is pending or enabled', () => {
    const { rerender } = renderWithProviders(
      <FormActionButtons
        submit={{
          label: 'Merge companies',
          pendingLabel: 'Merging...',
          pending: true,
          ariaDescribedBy: '  req-a req-b  ',
        }}
      />,
      { dict },
    )

    const pendingButton = screen.getByRole('button', { name: 'Merging...' })
    expect(pendingButton).toBeDisabled()
    expect(pendingButton).toHaveAttribute('aria-describedby', 'req-a req-b')

    rerender(
      <FormActionButtons
        submit={{
          label: 'Merge companies',
          ariaDescribedBy: 'req-a req-b',
        }}
      />,
    )

    const enabledButton = screen.getByRole('button', { name: 'Merge companies' })
    expect(enabledButton).toBeEnabled()
    expect(enabledButton).toHaveAttribute('aria-describedby', 'req-a req-b')
  })

  it.each([undefined, '', '   \t\n  '])(
    'omits aria-describedby when submit.ariaDescribedBy is %j',
    (ariaDescribedBy) => {
      renderWithProviders(
        <FormActionButtons
          submit={{
            label: 'Save',
            ariaDescribedBy,
          }}
        />,
        { dict },
      )

      const button = screen.getByRole('button', { name: 'Save' })
      expect(button).not.toHaveAttribute('aria-describedby')
    },
  )

  it('forwards submit.ariaDescribedBy unchanged through FormHeader and FormFooter', () => {
    renderWithProviders(
      <>
        <FormHeader
          mode="edit"
          title="Merge"
          actions={{
            submit: {
              formId: 'merge-form',
              label: 'Header submit',
              disabled: true,
              ariaDescribedBy: 'merge-requirements-header',
            },
          }}
        />
        <FormFooter
          actions={{
            submit: {
              formId: 'merge-form',
              label: 'Footer submit',
              disabled: true,
              ariaDescribedBy: 'merge-requirements-footer',
            },
          }}
        />
      </>,
      { dict },
    )

    expect(screen.getByRole('button', { name: 'Header submit' })).toHaveAttribute(
      'aria-describedby',
      'merge-requirements-header',
    )
    expect(screen.getByRole('button', { name: 'Footer submit' })).toHaveAttribute(
      'aria-describedby',
      'merge-requirements-footer',
    )
  })
})
