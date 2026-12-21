import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { JsonDisplay } from '../JsonDisplay'

describe('JsonDisplay localized clipboard controls', () => {
  it('keeps working without a translation provider', () => {
    render(<JsonDisplay data={{ status: 'expired' }} />)
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument()
  })

  it('translates both clipboard states and copies the displayed JSON', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    renderWithProviders(<JsonDisplay data={{ status: 'expired' }} />, {
      locale: 'pl', dict: { 'common.copy': 'Kopiuj', 'common.copied': 'Skopiowano do schowka' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Kopiuj' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Skopiowano do schowka' })).toBeInTheDocument())
    expect(writeText).toHaveBeenCalledWith(JSON.stringify({ status: 'expired' }, null, 2))
  })
})
