/** @jest-environment jsdom */

import * as React from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import en from '../../../i18n/en.json'
import { lazyCompanySection } from '../lazyCompanySection'

describe('company section loading', () => {
  it('keeps unsaved sibling edits through a failed download and retries with the current props', async () => {
    const body = ({ name }: { name: string }) => <p>{name}</p>
    const load = jest.fn(async () => body).mockRejectedValueOnce(new Error('Chunk unavailable'))
    const Section = lazyCompanySection(load)
    const page = (name: string) => (
      <>
        <input aria-label="Company" defaultValue="Old name" />
        <Section name={name} />
      </>
    )
    const view = renderWithProviders(page('Initial tab'), { dict: en })
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Unsaved name' } })
    expect(await screen.findByText(en['customers.companies.detail.sectionLoadError'])).toBeVisible()
    view.rerender(page('Current tab'))
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Current tab')).toBeVisible()
    expect(screen.getByRole('textbox')).toHaveValue('Unsaved name')
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('does not open a dismissed section when a pending download resolves', async () => {
    let finish!: (value: React.ComponentType) => void
    const download = new Promise<React.ComponentType>((resolve) => { finish = resolve })
    const Section = lazyCompanySection(() => download)
    const view = renderWithProviders(<Section />, { dict: en })
    expect(view.container.querySelector('[data-company-section-pending]')).toBeInTheDocument()
    view.rerender(<div />)
    await act(async () => { finish(() => <p>Closed tab</p>) })
    expect(screen.queryByText('Closed tab')).not.toBeInTheDocument()
  })
})
