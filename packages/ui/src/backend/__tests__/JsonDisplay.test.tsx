/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { JsonDisplay } from '../JsonDisplay'

const data = {
  kind: 'research',
  data: { lot: { number: 'L-42', blocked: true }, units: 1080, note: null },
  tags: ['a', 'b'],
}

describe('JsonDisplay', () => {
  it('expands to the initial depth and collapses deeper nodes with a count', () => {
    renderWithProviders(<JsonDisplay data={data} maxInitialDepth={2} />)
    expect(screen.getByText('"research"')).toBeTruthy()
    expect(screen.getByText('1080')).toBeTruthy()
    expect(screen.queryByText('"L-42"')).toBeNull()
    expect(screen.getByText('2 keys')).toBeTruthy()
  })

  it('expands a collapsed node on demand', () => {
    renderWithProviders(<JsonDisplay data={data} maxInitialDepth={2} />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }))
    expect(screen.getByText('"L-42"')).toBeTruthy()
  })

  it('expands everything with defaultExpanded', () => {
    renderWithProviders(<JsonDisplay data={data} defaultExpanded />)
    expect(screen.getByText('"L-42"')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Expand' })).toBeNull()
  })

  it('copies the pretty-printed payload', async () => {
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })
    renderWithProviders(<JsonDisplay data={data} />)
    fireEvent.click(screen.getByTestId('json-display-copy'))
    expect(writeText).toHaveBeenCalledWith(JSON.stringify(data, null, 2))
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeTruthy()
  })

  it('hides the copy action when showCopy is false and renders the title', () => {
    renderWithProviders(<JsonDisplay data={data} title="Payload" showCopy={false} />)
    expect(screen.getByText('Payload')).toBeTruthy()
    expect(screen.queryByTestId('json-display-copy')).toBeNull()
  })

  it('keeps working without a translation provider', () => {
    render(<JsonDisplay data={{ status: 'expired', code: 410 }} maxInitialDepth={0} />)
    expect(screen.getByRole('button', { name: 'Copy' })).toBeInTheDocument()
    expect(screen.getByText('2 keys')).toBeInTheDocument()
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
