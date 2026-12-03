/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import '@testing-library/jest-dom'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ChooseCompanyDialog } from '../ChooseCompanyDialog'

type ApiResponse = { ok: boolean; status: number; result: unknown }

const mockApiCall = jest.fn<Promise<ApiResponse>, [string, RequestInit?]>()

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCall: (path: string, init?: RequestInit) => mockApiCall(path, init),
}))

jest.mock('@open-mercato/ui/backend/modules/useModuleEnabled', () => ({
  useModuleEnabled: () => true,
}))

describe('ChooseCompanyDialog', () => {
  beforeEach(() => {
    mockApiCall.mockReset()
    mockApiCall.mockResolvedValue({
      ok: true,
      status: 200,
      result: {
        items: [
          { id: 'company-1', display_name: 'Acme', domain: 'acme.test' },
          { id: 'company-2', display_name: 'Globex', domain: 'globex.test' },
        ],
      },
    })
  })

  it('confirms the highlighted company when Cmd/Ctrl+Enter commits it from the search box', async () => {
    const onSelect = jest.fn()

    renderWithProviders(
      <ChooseCompanyDialog open contactLabel="Ada Lovelace" onCancel={jest.fn()} onSelect={onSelect} />,
    )

    await screen.findByText('Globex', {}, { timeout: 3000 })
    const search = screen.getByRole('combobox')
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'Enter', ctrlKey: true })

    await waitFor(() => expect(onSelect).toHaveBeenCalledTimes(1))
    expect(onSelect).toHaveBeenCalledWith({ entityId: 'company-2', displayName: 'Globex' })
  })
})
