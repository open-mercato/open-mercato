/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import { FilterBar } from '../FilterBar'
import { FilterOverlay, type FilterDef, type FilterOption } from '../FilterOverlay'

describe('FilterBar & FilterOverlay resilience (UI-11, UI-12)', () => {
  it('UI-11: counts and displays negative boolean filters, removes last negative choice, and cancels unapplied drafts on dismiss', () => {
    const onApply = jest.fn()
    const filters: FilterDef[] = [
      { id: 'live', label: 'Live', type: 'checkbox' },
      { id: 'q', label: 'Hint', type: 'text' },
    ]

    const { rerender } = render(
      <I18nProvider locale="en" dict={{}}>
        <FilterBar filters={filters} values={{ live: false }} onApply={onApply} />
      </I18nProvider>,
    )

    expect(screen.getByRole('button', { name: 'Filters 1' })).toBeInTheDocument()
    const negativeChip = screen.getByRole('button', { name: 'Live: No ×' })
    expect(negativeChip).toBeInTheDocument()

    fireEvent.click(negativeChip)
    expect(onApply).toHaveBeenCalledWith({})

    // Dismissing cancels unapplied changes on reopen
    onApply.mockClear()
    rerender(
      <I18nProvider locale="en" dict={{}}>
        <FilterBar filters={filters} values={{ q: 'Initial' }} onApply={onApply} />
      </I18nProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: /Filters/ }))
    const input = screen.getByRole('textbox') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Unapplied' } })
    fireEvent.click(screen.getByRole('button', { name: /close/i }))

    fireEvent.click(screen.getByRole('button', { name: /Filters/ }))
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Initial')
    fireEvent.click(screen.getAllByRole('button', { name: /^Apply$/ })[0])
    expect(onApply).toHaveBeenCalledWith({ q: 'Initial' })
  })

  it('UI-12: keeps pending async options alive across equal fresh filter arrays, ignores stale loaders, and supports error retry', async () => {
    const firstPending = Promise.withResolvers<FilterOption[]>()
    const loader1 = jest.fn(() => firstPending.promise)

    const buildOverlay = (loader: () => Promise<FilterOption[]>) => (
      <I18nProvider locale="en" dict={{}}>
        <FilterOverlay
          open={true}
          onOpenChange={() => {}}
          filters={[{ id: 'region', label: 'Region', type: 'select', multiple: true, loadOptions: loader }]}
          initialValues={{}}
          onApply={() => {}}
        />
      </I18nProvider>
    )

    const { rerender } = render(buildOverlay(loader1))
    expect(screen.getByText('Loading data…')).toBeInTheDocument()

    // Re-render with a fresh array instance carrying the same loader function
    rerender(buildOverlay(loader1))
    expect(loader1).toHaveBeenCalledTimes(1)

    await act(async () => {
      firstPending.resolve([{ value: 'east', label: 'East' }])
    })
    expect(screen.getByText('East')).toBeInTheDocument()

    // Changed loader function supersedes stale response
    const slowOld = Promise.withResolvers<FilterOption[]>()
    const fastNew = Promise.withResolvers<FilterOption[]>()
    const loaderSlow = jest.fn(() => slowOld.promise)
    const loaderFast = jest.fn(() => fastNew.promise)

    rerender(buildOverlay(loaderSlow))
    rerender(buildOverlay(loaderFast))

    await act(async () => {
      fastNew.resolve([{ value: 'west', label: 'West' }])
    })
    expect(screen.getByText('West')).toBeInTheDocument()

    await act(async () => {
      slowOld.resolve([{ value: 'stale', label: 'Stale' }])
    })
    expect(screen.queryByText('Stale')).not.toBeInTheDocument()
    expect(screen.getByText('West')).toBeInTheDocument()

    // Failure shows explicit recovery action and Retry loads options
    let attempt = 0
    const flakyLoader = jest.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Network down')
      return [{ value: 'north', label: 'North' }]
    })
    rerender(buildOverlay(flakyLoader))

    await waitFor(() => {
      expect(screen.getByText('Failed to load options.')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => {
      expect(screen.getByText('North')).toBeInTheDocument()
    })

    // Empty loaded result shows empty state distinct from loading
    const emptyLoader = jest.fn(async () => [])
    rerender(buildOverlay(emptyLoader))
    await waitFor(() => {
      expect(screen.getByText('No options available')).toBeInTheDocument()
    })
  })
})
