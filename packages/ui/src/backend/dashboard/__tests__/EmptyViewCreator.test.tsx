/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { EmptyViewCreator } from '../v2/EmptyViewCreator'

const dict = {
  'dashboard.v2.creator.title': 'What should this view show?',
  'dashboard.v2.creator.manual': 'Pick widgets myself',
  'dashboard.v2.creator.examples.sales': 'Morning sales check',
  'dashboard.v2.creator.examples.operations': 'Operations today',
  'dashboard.v2.creator.examples.crm': 'Sales team',
  'dashboard.v2.compose.examples.sales': 'Morning sales check: revenue, orders and what changed',
  'dashboard.v2.compose.examples.operations': 'Operations today: stuck orders and fulfillment',
  'dashboard.v2.compose.examples.crm': 'Sales team view: pipeline and follow-ups',
  'dashboard.v2.compose.generate': 'Compose view',
}

describe('EmptyViewCreator', () => {
  it('accepts the suggested goal with Tab and hands it to the creator on Enter', () => {
    const onCompose = jest.fn()
    renderWithProviders(<EmptyViewCreator onCompose={onCompose} />, { dict })
    const field = screen.getByRole('textbox', { name: 'What should this view show?' })

    fireEvent.keyDown(field, { key: 'Tab' })
    expect(field).toHaveValue('Morning sales check: revenue, orders and what changed')

    fireEvent.keyDown(field, { key: 'Enter' })
    expect(onCompose).toHaveBeenCalledWith('Morning sales check: revenue, orders and what changed')
  })

  it('starts the creator from an example chip and offers the manual catalog', () => {
    const onCompose = jest.fn()
    const onAddManually = jest.fn()
    renderWithProviders(<EmptyViewCreator onCompose={onCompose} onAddManually={onAddManually} />, { dict })

    fireEvent.click(screen.getByRole('button', { name: 'Sales team' }))
    expect(onCompose).toHaveBeenCalledWith('Sales team view: pipeline and follow-ups')

    fireEvent.click(screen.getByRole('button', { name: 'Pick widgets myself' }))
    expect(onAddManually).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Compose view' })).toBeDisabled()
  })
})
