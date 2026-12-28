/** @jest-environment jsdom */

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: {} }))
jest.mock('../injection/InjectionSpot', () => ({
  InjectionSpot: () => null,
  useInjectionWidgets: () => ({ widgets: [], loading: false, error: null }),
  useInjectionSpotEvents: () => ({ triggerEvent: async () => ({ ok: true }) }),
}))
jest.mock('../injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => ({ widgets: [], isLoading: false, error: null }),
}))

import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { CrudForm, type CrudField, type CrudFieldOption } from '../CrudForm'

const dict = {
  'ui.forms.select.loadingOptions': 'Loading options…',
  'ui.forms.select.noOptions': 'No options available.',
}

function Harness({ load }: { load: (revision: number) => Promise<CrudFieldOption[]> }) {
  const [revision, setRevision] = React.useState(0)
  const fields = React.useMemo<CrudField[]>(
    () => [{ id: 'target', label: 'Related record', type: 'select', loadOptions: () => load(revision) }],
    [load, revision],
  )
  return (
    <>
      <button type="button" onClick={() => setRevision((value) => value + 1)}>Rebuild fields</button>
      <CrudForm fields={fields} initialValues={{ target: 'a' }} onSubmit={() => {}} />
    </>
  )
}

const select = () => screen.getByRole('combobox', { name: 'Related record' })
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

describe('CrudForm select with a loadOptions function recreated on render', () => {
  it('keeps the options when the new loader answers with an equal list', async () => {
    const load = jest.fn(async () => [{ value: 'a', label: 'Option A' }])
    renderWithProviders(<Harness load={load} />, { dict })
    await waitFor(() => expect(select()).toHaveTextContent('Option A'))
    const callsBefore = load.mock.calls.length

    fireEvent.click(screen.getByRole('button', { name: 'Rebuild fields' }))
    await settle()

    expect(load.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(screen.queryByText('No options available.')).not.toBeInTheDocument()
    expect(select()).toHaveTextContent('Option A')
  })

  it('shows the new options when the new loader answers with a different list', async () => {
    const load = jest.fn(async (revision: number) => [{ value: 'a', label: `Option A${revision}` }])
    renderWithProviders(<Harness load={load} />, { dict })
    await waitFor(() => expect(select()).toHaveTextContent('Option A0'))
    fireEvent.click(screen.getByRole('button', { name: 'Rebuild fields' }))
    await waitFor(() => expect(select()).toHaveTextContent('Option A1'))
  })
})
