/** @jest-environment jsdom */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { ActivitiesSection } from '../ActivitiesSection'

jest.mock('../ActivityTimelineFilters', () => ({ ActivityTimelineFilters: () => null }))

const readApiMock = jest.fn()
jest.mock('../hooks/useActivityDeleteAccess', () => ({
  useActivityDeleteAccess: () => () => true,
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  readApiResultOrThrow: (url: string) => readApiMock(url),
  apiCallOrThrow: jest.fn(),
}))
jest.mock('../AiActionChips', () => ({ AiActionChips: () => null }))

it('disables history edits until the saved schedule replaces the previous row', async () => {
  const onEdit = jest.fn()
  const original = { id: 'meeting-1', title: 'Scheduled meeting', interactionType: 'meeting', status: 'done', scheduledAt: '2026-01-02T08:00:00Z', occurredAt: '2026-01-02T08:00:00Z' }
  const saved = { ...original, scheduledAt: '2026-01-02T15:00:00Z', occurredAt: '2026-01-02T15:00:00Z' }
  const section = (refreshKey: number) => (
    <ActivitiesSection entityId="company-1" useCanonicalInteractions addActionLabel="Add" emptyState={{ title: 'Empty' }} onEditActivity={onEdit} refreshKey={refreshKey} />
  )
  readApiMock.mockResolvedValueOnce({ items: [original] })
  const { rerender } = renderWithProviders(section(0))
  fireEvent.click(await screen.findByText('Scheduled meeting'))
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ scheduledAt: original.scheduledAt }))
  onEdit.mockClear()
  let release!: () => void
  const pending = new Promise<void>((resolve) => { release = resolve })
  readApiMock.mockImplementationOnce(async () => {
    await pending
    return { items: [saved] }
  })
  rerender(section(1))
  const title = screen.getByText('Scheduled meeting')
  fireEvent.click(title)
  fireEvent.keyDown(title, { key: 'Enter' })
  expect(onEdit).not.toHaveBeenCalled()
  release()
  await waitFor(() => expect(screen.getByText('Scheduled meeting').closest('[role="button"]')).toBeTruthy())
  fireEvent.click(screen.getByText('Scheduled meeting'))
  expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ scheduledAt: saved.scheduledAt }))
})
