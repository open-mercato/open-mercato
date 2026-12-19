import { act, render, screen } from '@testing-library/react'
import { emitOrganizationScopeChanged } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { AuthSessionGuard, notifyAuthIdentityChange } from '../src/backend/AuthSessionGuard'
import { LastOperationBanner } from '../src/backend/operations/LastOperationBanner'
import {
  clearAllOperations,
  getLastOperation,
  hasRedoCandidate,
  markUndoSuccess,
  pushOperation,
} from '../src/backend/operations/store'

jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }))
jest.mock('../src/backend/BackendChromeProvider', () => ({
  useBackendChrome: () => ({ isReady: true, payload: { grantedFeatures: ['audit_logs.undo_self'] } }),
}))
jest.mock('@open-mercato/shared/lib/i18n/context', () => ({ useT: () => (key: string) => key }))

const north = { tenantId: 'tenant', organizationId: 'north' }
const south = { tenantId: 'tenant', organizationId: 'south' }

function operation(id: string) {
  return {
    id,
    undoToken: `undo-${id}`,
    commandId: 'customers.people.update',
    resourceKind: 'customers.person',
    resourceId: id,
    actionLabel: id,
    executedAt: new Date().toISOString(),
  }
}

function shell(userId: string | null) {
  return <><AuthSessionGuard serverUserId={userId} /><LastOperationBanner /></>
}

beforeEach(() => {
  window.localStorage.clear()
  emitOrganizationScopeChanged({ tenantId: null, organizationId: null })
})

it('waits for the resolved owner and never adopts the legacy stack or an early operation', () => {
  window.localStorage.setItem('om:last-operations:v1', JSON.stringify({
    stack: [{ ...operation('Legacy'), receivedAt: Date.now() }], undone: [],
  }))
  const view = render(shell('user'))
  act(() => pushOperation(operation('Early')))
  expect(screen.queryByRole('status')).toBeNull()
  expect(getLastOperation()).toBeNull()
  view.rerender(shell(null))
  act(() => emitOrganizationScopeChanged(north))
  expect(screen.queryByRole('status')).toBeNull()
  view.rerender(shell('user'))
  expect(screen.queryByRole('status')).toBeNull()
  act(() => pushOperation(operation('Current')))
  expect(screen.getByRole('status')).toHaveTextContent('Current')
  expect(window.localStorage.getItem('om:last-operations:v1')).not.toContain('Current')
})

it('switches undo and redo with the workspace, including a direct SSO return without login cleanup', () => {
  emitOrganizationScopeChanged(north)
  const view = render(shell('user'))
  act(() => {
    pushOperation(operation('North'))
    pushOperation(operation('Undone'))
    markUndoSuccess('undo-Undone')
  })
  expect(screen.getByRole('status')).toHaveTextContent('North')
  expect(hasRedoCandidate('Undone')).toBe(true)
  act(() => emitOrganizationScopeChanged(south))
  expect(screen.queryByRole('status')).toBeNull()
  expect(hasRedoCandidate('Undone')).toBe(false)
  act(() => pushOperation(operation('South')))
  act(() => emitOrganizationScopeChanged({ ...south, tenantId: 'other' }))
  expect(screen.queryByRole('status')).toBeNull()
  act(() => emitOrganizationScopeChanged(north))
  expect(screen.getByRole('status')).toHaveTextContent('North')
  expect(hasRedoCandidate('Undone')).toBe(true)
  view.rerender(shell('other-user'))
  expect(screen.queryByRole('status')).toBeNull()
  expect(hasRedoCandidate('Undone')).toBe(false)
  view.unmount()
  expect(getLastOperation()).toBeNull()
  emitOrganizationScopeChanged(south)
  render(shell('user'))
  expect(screen.getByRole('status')).toHaveTextContent('South')
})

it('discards the previous selection on ordinary login until the switcher resolves again', () => {
  emitOrganizationScopeChanged(north)
  const view = render(shell('user'))
  act(() => pushOperation(operation('North')))
  view.unmount()
  clearAllOperations()
  notifyAuthIdentityChange()
  render(shell('user'))
  expect(screen.queryByRole('status')).toBeNull()
  act(() => emitOrganizationScopeChanged(south))
  expect(screen.queryByRole('status')).toBeNull()
  act(() => pushOperation(operation('South')))
  expect(screen.getByRole('status')).toHaveTextContent('South')
})
