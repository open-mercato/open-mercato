/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { PerspectiveDto, RolePerspectiveDto } from '@open-mercato/shared/modules/perspectives/types'
import { PerspectiveSidebar, type PerspectiveSidebarProps } from '../PerspectiveSidebar'

const mockFlash = jest.fn()
jest.mock('../FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('../columns/ColumnChooserPanel', () => ({ ColumnChooserSection: () => null }))

const PERSONAL_VIEW: PerspectiveDto = {
  id: 'persp-1',
  name: 'My view',
  tableId: 'customers.people.list',
  settings: { searchValue: 'acme' },
  isDefault: false,
  createdAt: '2026-08-06T00:00:00.000Z',
  updatedAt: '2026-08-06T00:00:00.000Z',
}

const DEFAULT_PERSONAL_VIEW: PerspectiveDto = {
  ...PERSONAL_VIEW,
  id: 'persp-default',
  name: 'Default view',
  isDefault: true,
}

const ROLE_VIEW: RolePerspectiveDto = {
  id: 'role-1',
  name: 'Team view',
  tableId: 'customers.people.list',
  settings: { searchValue: 'team' },
  isDefault: true,
  createdAt: '2026-08-06T00:00:00.000Z',
  updatedAt: '2026-08-06T00:00:00.000Z',
  roleId: 'role-sales',
  roleName: 'Sales',
  tenantId: null,
  organizationId: null,
}

function renderSidebar(overrides: Partial<PerspectiveSidebarProps> = {}) {
  const onSave = jest.fn<Promise<void>, Parameters<PerspectiveSidebarProps['onSave']>>(async () => {})
  const props: PerspectiveSidebarProps = {
    open: true,
    onOpenChange: () => {},
    loading: false,
    perspectives: [],
    rolePerspectives: [],
    roles: [],
    activePerspectiveId: null,
    onActivatePerspective: () => {},
    onDeletePerspective: async () => {},
    onClearRole: async () => {},
    onSave,
    canApplyToRoles: false,
    availableColumns: [{ key: 'email', label: 'Email' }],
    visibleColumnKeys: ['email'],
    columnOrder: ['email'],
    onToggleColumn: () => {},
    onReorderColumns: () => {},
    saving: false,
    deletingIds: [],
    roleClearingIds: [],
    ...overrides,
  }
  const utils = render(
    <I18nProvider locale="en" dict={{}}>
      <PerspectiveSidebar {...props} />
    </I18nProvider>,
  )
  const rerenderWith = (next: Partial<PerspectiveSidebarProps>) => {
    utils.rerender(
      <I18nProvider locale="en" dict={{}}>
        <PerspectiveSidebar {...props} {...next} />
      </I18nProvider>,
    )
  }
  return { ...utils, onSave, rerenderWith }
}

describe('PerspectiveSidebar "Set as default" control (#2036)', () => {
  beforeEach(() => {
    mockFlash.mockClear()
  })

  it('disables "Set as default" and renders helper text when no saved view is active', () => {
    const { onSave } = renderSidebar({ perspectives: [], activePerspectiveId: null })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    const helperText = screen.getByText('Create or select a saved view before setting it as default.')

    expect(checkbox).toBeDisabled()
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(checkbox).toHaveAttribute('aria-describedby', helperText.id)

    fireEvent.click(checkbox)
    expect(onSave).not.toHaveBeenCalled()
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('disables "Set as default" with shared-view helper text when a role perspective is active', () => {
    const { onSave } = renderSidebar({
      perspectives: [PERSONAL_VIEW],
      rolePerspectives: [ROLE_VIEW],
      activePerspectiveId: ROLE_VIEW.id,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    const helperText = screen.getByText(
      'Shared views cannot be set as your personal default directly. Clone this view to save a personal copy first.',
    )

    expect(checkbox).toBeDisabled()
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(checkbox).toHaveAttribute('aria-describedby', helperText.id)

    fireEvent.click(checkbox)
    expect(onSave).not.toHaveBeenCalled()
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('enables "Set as default" in new-view mode, persists isDefault on create, and resets on cancel', async () => {
    const { onSave } = renderSidebar({ perspectives: [], activePerspectiveId: null })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    expect(checkbox).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    expect(checkbox).toBeEnabled()
    expect(screen.queryByText('Create or select a saved view before setting it as default.')).toBeNull()

    fireEvent.click(checkbox)
    expect(checkbox).toHaveAttribute('aria-checked', 'true')
    expect(onSave).not.toHaveBeenCalled()

    // Canceling new-view mode restores the disabled/unchecked state.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(checkbox).toBeDisabled()
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText('Create or select a saved view before setting it as default.')).toBeInTheDocument()

    // Re-enter new-view mode, mark as default, and submit.
    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    fireEvent.click(checkbox)
    fireEvent.change(screen.getByPlaceholderText('View name...'), { target: { value: 'Daily default' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create view' }))
    })

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Daily default',
      isDefault: true,
      perspectiveId: null,
      createOnly: true,
    }))
  })

  it('enables "Set as default" for an active personal view and persists immediately on toggle', async () => {
    const { onSave } = renderSidebar({
      perspectives: [PERSONAL_VIEW, DEFAULT_PERSONAL_VIEW],
      activePerspectiveId: PERSONAL_VIEW.id,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    expect(checkbox).toBeEnabled()
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(checkbox).not.toHaveAttribute('aria-describedby')

    await act(async () => {
      fireEvent.click(checkbox)
    })

    expect(checkbox).toHaveAttribute('aria-checked', 'true')
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      name: PERSONAL_VIEW.name,
      isDefault: true,
      perspectiveId: PERSONAL_VIEW.id,
    }))
    expect(mockFlash).toHaveBeenCalledWith('View saved', 'success')
  })

  it('reverts checkbox state when saving "Set as default" fails', async () => {
    const onSave = jest.fn(async () => {
      throw new Error('Network error')
    })
    renderSidebar({
      perspectives: [PERSONAL_VIEW],
      activePerspectiveId: PERSONAL_VIEW.id,
      onSave,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    expect(checkbox).toHaveAttribute('aria-checked', 'false')

    await act(async () => {
      fireEvent.click(checkbox)
    })

    expect(onSave).toHaveBeenCalledTimes(1)
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(mockFlash).toHaveBeenCalledWith('Failed to save view', 'error')
  })

  it('restores active personal default state after canceling new-view mode', () => {
    renderSidebar({
      perspectives: [DEFAULT_PERSONAL_VIEW],
      activePerspectiveId: DEFAULT_PERSONAL_VIEW.id,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    expect(checkbox).toBeEnabled()
    expect(checkbox).toHaveAttribute('aria-checked', 'true')

    fireEvent.click(screen.getByRole('button', { name: 'New' }))
    expect(checkbox).toHaveAttribute('aria-checked', 'false')

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(checkbox).toBeEnabled()
    expect(checkbox).toHaveAttribute('aria-checked', 'true')
  })
})
