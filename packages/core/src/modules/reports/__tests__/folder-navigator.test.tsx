/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { FOLDERS_PANEL_STORAGE_KEY, FolderNavigator, groupFolders, type FolderRow } from '../components/FolderNavigator'

const folders: FolderRow[] = [
  { id: 'f1', parentFolderId: null, kind: 'private', ownerUserId: 'u1', ownedByViewer: true, name: 'Sales', position: 0, permission: 'edit' },
  { id: 'f2', parentFolderId: null, kind: 'public', ownerUserId: 'u2', ownedByViewer: false, name: 'Shared KPIs', position: 0, permission: 'view' },
]

function renderNavigator() {
  const t = ((_key: string, fallback?: string) => fallback ?? _key) as never
  return renderWithProviders(
    <FolderNavigator
      groups={groupFolders(folders)}
      selectedFolderId={null}
      onSelect={jest.fn()}
      onCreateFolder={jest.fn()}
      onShareFolder={jest.fn()}
      onRenameFolder={jest.fn()}
      onMoveFolder={jest.fn()}
      onDeleteFolder={jest.fn()}
      isLoading={false}
      t={t}
    />,
  )
}

describe('FolderNavigator collapse', () => {
  beforeEach(() => window.localStorage.clear())

  test('hides the panel to a rail and shows it again, remembering the choice', () => {
    renderNavigator()
    expect(screen.getByTestId('reports-folders-panel')).toBeTruthy()
    expect(screen.getByText('Sales')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Hide folders' }))
    expect(screen.queryByTestId('reports-folders-panel')).toBeNull()
    expect(screen.queryByText('Sales')).toBeNull()
    expect(screen.getByTestId('reports-folders-rail')).toBeTruthy()
    expect(window.localStorage.getItem(FOLDERS_PANEL_STORAGE_KEY)).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Show folders' }))
    expect(screen.getByTestId('reports-folders-panel')).toBeTruthy()
    expect(screen.getByText('Sales')).toBeTruthy()
    expect(window.localStorage.getItem(FOLDERS_PANEL_STORAGE_KEY)).toBe('false')
  })

  test('opens collapsed when the panel was hidden before', () => {
    window.localStorage.setItem(FOLDERS_PANEL_STORAGE_KEY, 'true')
    renderNavigator()
    expect(screen.getByTestId('reports-folders-rail')).toBeTruthy()
    expect(screen.queryByText('Sales')).toBeNull()
  })

  test('folder groups keep their own chevron toggle', () => {
    renderNavigator()
    const mine = screen.getByRole('button', { name: /My Reports/ })
    expect(mine.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(mine)
    expect(mine.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByText('Sales')).toBeNull()
    expect(screen.getByText('Shared KPIs')).toBeTruthy()
  })
})
