/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { GroupPickerField } from '../GroupPickerField'

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({ readApiResultOrThrow: jest.fn() }))

it('labels and clears a stored group that no longer resolves', async () => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ items: [] })
  const onChange = jest.fn()
  renderWithProviders(<GroupPickerField value="deleted-id" onChange={onChange} context={{}} />)
  expect(screen.queryByDisplayValue('deleted-id')).toBeNull()
  expect(await screen.findByDisplayValue('Deleted or unknown group')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Clear value' }))
  expect(onChange).toHaveBeenCalledWith(null)
})

it('shows the group name for a stored group', async () => {
  jest.mocked(readApiResultOrThrow).mockResolvedValue({ items: [{ id: 'group-id', name: 'Wholesale' }] })
  renderWithProviders(<GroupPickerField value="group-id" onChange={jest.fn()} context={{}} />)
  expect(await screen.findByDisplayValue('Wholesale')).toBeTruthy()
})
