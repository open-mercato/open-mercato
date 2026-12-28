/** @jest-environment jsdom */

import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { LastContactedFact } from '../LastContactedFact'

const contactedAt = '2026-03-16T12:00:00.000Z'
const formattedDate = new Intl.DateTimeFormat('pl', { dateStyle: 'medium' }).format(new Date(contactedAt))

describe.each(['header', 'highlight'] as const)('LastContactedFact %s', (variant) => {
  it('renders the localized date with help', async () => {
    renderWithProviders(<LastContactedFact variant={variant} value={contactedAt} />, { locale: 'pl' })
    expect(screen.getByText('Last contacted')).toBeInTheDocument()
    expect(screen.getByText(formattedDate).tagName).toBe(variant === 'header' ? 'DD' : 'P')
    fireEvent.click(screen.getByRole('button', { name: /Last contacted/ }))
    expect(await screen.findByText('Latest completed call, email or meeting you can see')).toBeInTheDocument()
  })

  it('keeps the label and help for an authorized record with no visible contact', () => {
    renderWithProviders(<LastContactedFact variant={variant} value={null} />)
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Last contacted/ })).toBeInTheDocument()
  })

  it('renders nothing when the field is absent', () => {
    const { container } = renderWithProviders(<LastContactedFact variant={variant} value={undefined} />)
    expect(container).toBeEmptyDOMElement()
  })
})

it.each([contactedAt, null])('replaces %s with the refresh failure and retries only on click', (value) => {
  const onRetry = jest.fn()
  renderWithProviders(<LastContactedFact variant="header" value={value} unavailable onRetry={onRetry} />, { locale: 'pl' })
  expect(screen.getByText("Couldn't refresh")).toBeInTheDocument()
  expect(screen.queryByText(formattedDate)).not.toBeInTheDocument()
  expect(screen.queryByText('—')).not.toBeInTheDocument()
  expect(onRetry).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(onRetry).toHaveBeenCalledTimes(1)
})

it('keeps an absent field hidden after a failed refresh', () => {
  const { container } = renderWithProviders(
    <LastContactedFact variant="header" value={undefined} unavailable onRetry={jest.fn()} />,
  )
  expect(container).toBeEmptyDOMElement()
})
