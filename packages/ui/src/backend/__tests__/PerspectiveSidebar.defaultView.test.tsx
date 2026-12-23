/** @jest-environment jsdom */
import * as React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider } from '@open-mercato/shared/lib/i18n/context'
import type { PerspectiveDto, RolePerspectiveDto } from '@open-mercato/shared/modules/perspectives/types'
import { PerspectiveSidebar, type PerspectiveSidebarProps } from '../PerspectiveSidebar'

const mockFlash = jest.fn()
const mockSurfaceRecordConflict = jest.fn(() => false)
jest.mock('../FlashMessages', () => ({ flash: (...args: unknown[]) => mockFlash(...args) }))
jest.mock('../conflicts', () => ({
  surfaceRecordConflict: (...args: unknown[]) => mockSurfaceRecordConflict(...args),
}))
jest.mock('../columns/ColumnChooserPanel', () => ({
  ColumnChooserSection: (props: { onToggleColumn: (key: string) => void }) => (
    <button type="button" data-testid="toggle-column" onClick={() => props.onToggleColumn('email')} />
  ),
}))

const PERSONAL_VIEW: PerspectiveDto = {
  id: 'persp-1',
  name: 'My view',
  tableId: 'customers.people.list',
  settings: { searchValue: 'acme' },
  isDefault: false,
  createdAt: '2026-08-06T00:00:00.000Z',
  updatedAt: '2026-08-06T00:00:00.000Z',
}

const SECOND_PERSONAL_VIEW: PerspectiveDto = {
  ...PERSONAL_VIEW,
  id: 'persp-2',
  name: 'Second view',
  isDefault: false,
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
    mockSurfaceRecordConflict.mockReset()
    mockSurfaceRecordConflict.mockReturnValue(false)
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

  it('unchecks "Set as default" on an active default personal view and persists isDefault: false', async () => {
    const { onSave } = renderSidebar({
      perspectives: [DEFAULT_PERSONAL_VIEW, PERSONAL_VIEW],
      activePerspectiveId: DEFAULT_PERSONAL_VIEW.id,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    expect(checkbox).toBeEnabled()
    expect(checkbox).toHaveAttribute('aria-checked', 'true')

    await act(async () => {
      fireEvent.click(checkbox)
    })

    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(onSave).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      name: DEFAULT_PERSONAL_VIEW.name,
      isDefault: false,
      perspectiveId: DEFAULT_PERSONAL_VIEW.id,
    }))
    expect(mockFlash).toHaveBeenCalledWith('View saved', 'success')
  })

  it('reverts checkbox state without generic error flash on 409 conflict', async () => {
    mockSurfaceRecordConflict.mockReturnValue(true)
    const conflictErr = Object.assign(new Error('Conflict'), { status: 409 })
    const onSave = jest.fn(async () => {
      throw conflictErr
    })
    renderSidebar({
      perspectives: [PERSONAL_VIEW],
      activePerspectiveId: PERSONAL_VIEW.id,
      onSave,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    await act(async () => {
      fireEvent.click(checkbox)
    })

    expect(mockSurfaceRecordConflict).toHaveBeenCalledWith(conflictErr, expect.any(Function))
    expect(checkbox).toHaveAttribute('aria-checked', 'false')
    expect(mockFlash).not.toHaveBeenCalled()
  })

  it('disables "Set as default" while the active personal view is being deleted', () => {
    const { onSave } = renderSidebar({
      perspectives: [PERSONAL_VIEW],
      activePerspectiveId: PERSONAL_VIEW.id,
      deletingIds: [PERSONAL_VIEW.id],
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    expect(checkbox).toBeDisabled()
    fireEvent.click(checkbox)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('syncs checkbox when switching from a role-view column toggle to a default personal view within 400ms', async () => {
    jest.useFakeTimers()
    try {
      const { onSave, rerenderWith } = renderSidebar({
        perspectives: [DEFAULT_PERSONAL_VIEW],
        rolePerspectives: [ROLE_VIEW],
        activePerspectiveId: ROLE_VIEW.id,
      })

      fireEvent.click(screen.getByTestId('toggle-column'))
      rerenderWith({ activePerspectiveId: DEFAULT_PERSONAL_VIEW.id })

      const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
      expect(checkbox).toBeEnabled()
      expect(checkbox).toHaveAttribute('aria-checked', 'true')

      fireEvent.click(screen.getByTestId('toggle-column'))
      await act(async () => {
        jest.advanceTimersByTime(500)
      })

      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
        perspectiveId: DEFAULT_PERSONAL_VIEW.id,
        isDefault: true,
      }))
    } finally {
      jest.runOnlyPendingTimers()
      jest.useRealTimers()
    }
  })

  it('preserves active personal isDefault in a pending column autosave when entering new-view mode', async () => {
    jest.useFakeTimers()
    try {
      const { onSave } = renderSidebar({
        perspectives: [DEFAULT_PERSONAL_VIEW],
        activePerspectiveId: DEFAULT_PERSONAL_VIEW.id,
      })

      fireEvent.click(screen.getByTestId('toggle-column'))
      fireEvent.click(screen.getByRole('button', { name: 'New' }))
      await act(async () => {
        jest.advanceTimersByTime(500)
      })

      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
        perspectiveId: DEFAULT_PERSONAL_VIEW.id,
        isDefault: true,
      }))
    } finally {
      jest.runOnlyPendingTimers()
      jest.useRealTimers()
    }
  })

  it('syncs checkbox to a different non-default view when switching while a default toggle is in flight', async () => {
    let rejectToggle: ((err: Error) => void) | undefined
    const onSave = jest.fn(() => new Promise<void>((_resolve, reject) => { rejectToggle = reject }))
    const { rerenderWith } = renderSidebar({
      perspectives: [PERSONAL_VIEW, SECOND_PERSONAL_VIEW],
      activePerspectiveId: PERSONAL_VIEW.id,
      onSave,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    fireEvent.click(checkbox)
    expect(checkbox).toHaveAttribute('aria-checked', 'true')

    rerenderWith({ activePerspectiveId: SECOND_PERSONAL_VIEW.id })
    expect(checkbox).toHaveAttribute('aria-checked', 'false')

    await act(async () => {
      rejectToggle?.(new Error('Failed'))
    })

    expect(checkbox).toHaveAttribute('aria-checked', 'false')
  })

  it('restores optimistic pending state when switching A -> B -> A while A default toggle is in flight, and reverts on reject', async () => {
    let rejectToggle: ((err: Error) => void) | undefined
    const onSave = jest.fn(() => new Promise<void>((_resolve, reject) => { rejectToggle = reject }))
    const { rerenderWith } = renderSidebar({
      perspectives: [PERSONAL_VIEW, SECOND_PERSONAL_VIEW],
      activePerspectiveId: PERSONAL_VIEW.id,
      onSave,
    })

    const checkbox = screen.getByRole('checkbox', { name: 'Set as default' })
    fireEvent.click(checkbox)
    expect(checkbox).toHaveAttribute('aria-checked', 'true')

    rerenderWith({ activePerspectiveId: SECOND_PERSONAL_VIEW.id })
    expect(checkbox).toHaveAttribute('aria-checked', 'false')

    rerenderWith({ activePerspectiveId: PERSONAL_VIEW.id })
    expect(checkbox).toHaveAttribute('aria-checked', 'true')

    await act(async () => {
      rejectToggle?.(new Error('Failed'))
    })

    expect(checkbox).toHaveAttribute('aria-checked', 'false')
  })
})
