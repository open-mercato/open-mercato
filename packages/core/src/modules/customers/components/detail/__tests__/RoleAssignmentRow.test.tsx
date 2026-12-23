/**
 * @jest-environment jsdom
 */
import * as React from 'react'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@open-mercato/shared/lib/testing/renderWithProviders'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { RoleAssignmentRow } from '../RoleAssignmentRow'

let mockGrantedFeatures: string[] = ['customers.roles.manage']
const mockConfirm = jest.fn(async () => true)
const scopedHeadersLog: Array<Record<string, string>> = []
jest.mock('@open-mercato/ui/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ payload: { grantedFeatures: mockGrantedFeatures } }),
  useCurrentOrganization: () => ({ id: 'organization-1' }),
}))

jest.mock('@open-mercato/ui/backend/FlashMessages', () => ({
  flash: jest.fn(),
}))

jest.mock('@open-mercato/ui/backend/conflicts', () => ({
  surfaceRecordConflict: jest.fn(() => false),
}))

jest.mock('@open-mercato/ui/backend/utils/apiCall', () => ({
  apiCallOrThrow: jest.fn(),
  withScopedApiRequestHeaders: async (headers: Record<string, string>, run: () => Promise<unknown>) => {
    scopedHeadersLog.push(headers)
    return run()
  },
}))

jest.mock('@open-mercato/ui/backend/inputs/LookupSelect', () => ({
  LookupSelect: ({ onChange }: { onChange: (value: string | null) => Promise<void> }) => (
    <button type="button" onClick={() => { void onChange('user-2') }}>
      pick-user-2
    </button>
  ),
}))

jest.mock('@open-mercato/ui/backend/confirm-dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (...args: unknown[]) => mockConfirm(...args),
    ConfirmDialogElement: null,
  }),
}))

describe('RoleAssignmentRow', () => {
  beforeEach(() => {
    mockGrantedFeatures = ['customers.roles.manage']
    scopedHeadersLog.length = 0
    jest.mocked(surfaceRecordConflict).mockReset()
    jest.mocked(surfaceRecordConflict).mockReturnValue(false)
    jest.mocked(flash).mockClear()
    jest.mocked(apiCallOrThrow).mockReset()
    mockConfirm.mockReset()
    mockConfirm.mockResolvedValue(true)
  })
  it('keeps long identity values and actions in wrap-safe containers', () => {
    renderWithProviders(
      <RoleAssignmentRow
        role={{
          id: 'role-1',
          roleType: 'account_manager',
          userId: 'user-1',
          userName: 'admin@acme.com',
          userEmail: 'very.long.email.address+with+segments@acme.example.com',
          userPhone: null,
          createdAt: new Date().toISOString(),
        }}
        roleTypeLabel="Strategic Relationship Owner"
        runMutationWithContext={async (operation) => operation()}
        entityType="person"
        entityId="person-1"
        onRemoved={() => {}}
        onUpdated={() => {}}
      />,
    )

    expect(screen.getByText('Strategic Relationship Owner')).toHaveClass('break-words')
    expect(screen.getByText('admin@acme.com')).toHaveClass('break-all')
    expect(screen.getByText('very.long.email.address+with+segments@acme.example.com')).toHaveClass('break-all')
    expect(screen.getByRole('button', { name: 'Change user' })).toHaveClass('w-full')
  })

  it('hands Change user to the host instead of opening the inline lookup when onChangeUser is given (#7490)', () => {
    const onChangeUser = jest.fn()
    renderWithProviders(
      <RoleAssignmentRow
        role={{ id: 'role-1', roleType: 'account_manager', userId: 'user-1', userName: 'Ada Lovelace' }}
        roleTypeLabel="Account manager"
        runMutationWithContext={async (operation) => operation()}
        entityType="company"
        entityId="company-1"
        onRemoved={() => {}}
        onUpdated={() => {}}
        onChangeUser={onChangeUser}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Change user' }))
    expect(onChangeUser).toHaveBeenCalledTimes(1)
    expect(screen.queryByPlaceholderText('Search team member...')).not.toBeInTheDocument()
  })
  it('hides reassignment and removal while preserving identity for a viewer', () => {
    mockGrantedFeatures = ['customers.roles.view']
    renderWithProviders(
      <RoleAssignmentRow
        role={{ id: 'role-1', roleType: 'account_manager', userId: 'user-1', userName: 'Ada Lovelace' }}
        roleTypeLabel="Account manager"
        runMutationWithContext={async (operation) => operation()}
        entityType="company"
        entityId="company-1"
        onRemoved={() => {}}
        onUpdated={() => {}}
      />,
    )
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change user' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove role' })).not.toBeInTheDocument()
  })

  it('surfaces the server 404 reason and refreshes on stale inline update (#8880)', async () => {
    const onUpdated = jest.fn()
    jest.mocked(apiCallOrThrow).mockRejectedValueOnce(Object.assign(new Error('Role not found'), { status: 404 }))
    renderWithProviders(
      <RoleAssignmentRow
        role={{ id: 'role-1', roleType: 'account_manager', userId: 'user-1', userName: 'Ada Lovelace' }}
        roleTypeLabel="Account manager"
        runMutationWithContext={async (operation) => operation()}
        entityType="company"
        entityId="company-1"
        onRemoved={() => {}}
        onUpdated={onUpdated}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Change user' }))
    fireEvent.click(screen.getByRole('button', { name: 'pick-user-2' }))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith('Role not found. Showing the latest assignments.', 'error')
    })
    expect(onUpdated).toHaveBeenCalledTimes(1)
  })

  it('surfaces the server 404 reason and refreshes on stale remove (#8880)', async () => {
    const onRemoved = jest.fn()
    jest.mocked(apiCallOrThrow).mockRejectedValueOnce(Object.assign(new Error('Role not found'), { status: 404 }))
    renderWithProviders(
      <RoleAssignmentRow
        role={{ id: 'role-1', roleType: 'account_manager', userId: 'user-1', userName: 'Ada Lovelace' }}
        roleTypeLabel="Account manager"
        runMutationWithContext={async (operation) => operation()}
        entityType="company"
        entityId="company-1"
        onRemoved={onRemoved}
        onUpdated={() => {}}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Remove role' }))

    await waitFor(() => {
      expect(flash).toHaveBeenCalledWith('Role not found. Showing the latest assignments.', 'error')
    })
    expect(onRemoved).toHaveBeenCalledTimes(1)
  })

  it('sends the optimistic-lock header on inline reassign and surfaces 409 conflicts via the conflict bar (#8869)', async () => {
    const version = '2026-12-01T10:00:00.000Z'
    const onUpdated = jest.fn()
    const conflict = Object.assign(new Error('record_modified'), {
      status: 409,
      body: {
        error: 'record_modified',
        code: 'optimistic_lock_conflict',
        currentUpdatedAt: '2026-12-01T10:00:05.000Z',
        expectedUpdatedAt: version,
      },
    })
    jest.mocked(apiCallOrThrow).mockRejectedValueOnce(conflict)
    jest.mocked(surfaceRecordConflict).mockReturnValueOnce(true)

    renderWithProviders(
      <RoleAssignmentRow
        role={{ id: 'role-1', roleType: 'account_manager', userId: 'user-1', userName: 'Ada Lovelace', updatedAt: version }}
        roleTypeLabel="Account manager"
        runMutationWithContext={async (operation) => operation()}
        entityType="company"
        entityId="company-1"
        onRemoved={() => {}}
        onUpdated={onUpdated}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Change user' }))
    fireEvent.click(screen.getByRole('button', { name: 'pick-user-2' }))

    await waitFor(() => {
      expect(scopedHeadersLog).toContainEqual({ [OPTIMISTIC_LOCK_HEADER_NAME]: version })
    })
    await waitFor(() => {
      expect(surfaceRecordConflict).toHaveBeenCalledWith(conflict, expect.any(Function), { onRefresh: onUpdated })
    })
    expect(onUpdated).toHaveBeenCalledTimes(1)
    expect(flash).not.toHaveBeenCalled()
  })

})
