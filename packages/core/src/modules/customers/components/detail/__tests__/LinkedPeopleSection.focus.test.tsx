/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { LinkedPeopleSection, type LinkedPeopleSectionProps } from '../LinkedPeopleSection'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => '/backend/customers/companies-v2/company-1',
  useSearchParams: () => new URLSearchParams(),
}))

jest.mock('@open-mercato/shared/modules/widgets/injection-loader', () => ({
  getInjectionRegistryVersion: () => 0,
  subscribeToInjectionRegistryChanges: () => () => {},
  loadInjectionWidgetsForSpot: jest.fn(async () => []),
  loadInjectionDataWidgetsForSpot: jest.fn(async () => []),
}))

const mockNoInjectedDataWidgets = { widgets: [], isLoading: false, error: null }
jest.mock('@open-mercato/ui/backend/injection/useInjectionDataWidgets', () => ({
  useInjectionDataWidgets: () => mockNoInjectedDataWidgets,
}))

it.each(['Escape', 'Cancel'])('returns focus to the current launcher after a loading transition and %s', async (action) => {
  let finishLoad: ((value: Awaited<ReturnType<LinkedPeopleSectionProps['loadPage']>>) => void) | undefined
  const pendingPage = new Promise<Awaited<ReturnType<LinkedPeopleSectionProps['loadPage']>>>((resolve) => {
    finishLoad = resolve
  })
  const loadPage = () => pendingPage
  renderWithProviders(
    <LinkedPeopleSection
      scopeId="company-1"
      loadPage={loadPage}
      fallbackPeople={[{ id: 'person-1', displayName: 'Avery Stone' }]}
      onUnlink={async () => undefined}
      linkAdapter={{
        kind: 'person', dialogTitle: 'Link people', searchPlaceholder: 'Search people',
        searchEmptyHint: 'None', selectedEmptyHint: 'No selection', confirmButtonLabel: 'Apply selection',
        searchPage: async () => ({ items: [{ id: 'person-2', label: 'Selected Person' }], totalPages: 1 }), fetchByIds: async () => [],
      }}
      onLinkConfirm={async () => undefined}
      sectionTitle="People"
      searchPlaceholder="Search"
      linkActionLabel="Choose linked people"
      emptyLabel="Nobody"
      emptyState={{ title: 'Nobody yet', actionLabel: 'Add' }}
    />,
  )
  const originalLauncher = screen.getByRole('button', { name: 'Choose linked people' })
  originalLauncher.focus()
  fireEvent.click(originalLauncher)
  await screen.findByRole('dialog', { name: 'Link people' })
  const search = screen.getByRole('textbox', { name: 'Search people' })
  fireEvent.change(search, { target: { value: 'Selected' } })
  const result = await screen.findByText('Selected Person')
  fireEvent.click(result.closest('[role="button"]')!)
  await screen.findByText('1 person selected')
  await act(async () => finishLoad?.({ items: [], page: 1, total: 0, totalPages: 1 }))
  await waitFor(() => expect(originalLauncher.isConnected).toBe(false))
  const currentLauncher = screen.getByRole('button', { name: 'Choose linked people', hidden: true })
  const dialog = await screen.findByRole('dialog', { name: 'Link people' })
  expect(screen.getByRole('textbox', { name: 'Search people' })).toHaveValue('Selected')
  expect(screen.getByText('1 person selected')).toBeInTheDocument()
  if (action === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' })
  else fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  await waitFor(() => expect(currentLauncher).toHaveFocus())
})
