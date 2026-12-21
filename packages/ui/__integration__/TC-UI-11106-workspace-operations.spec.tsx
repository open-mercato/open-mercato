import { serializeOperationMetadata } from '@open-mercato/shared/lib/commands/operationMetadata'
import { apiFetch } from '../src/backend/utils/api'
import { act, render, screen } from '@testing-library/react'
import { emitOrganizationScopeChanged, ORGANIZATION_SCOPE_CHANGED_EVENT } from '@open-mercato/shared/lib/frontend/organizationEvents'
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

describe('saving a person before the organization switcher finishes loading', () => {
  const browser = window as Window & { __omOriginalFetch?: () => Promise<Response> }
  beforeEach(() => {
    document.cookie = 'om_selected_org=north; path=/'
    document.cookie = 'om_selected_tenant=tenant; path=/'
  })

  afterEach(() => {
    document.cookie = 'om_selected_org=; max-age=0; path=/'
    document.cookie = 'om_selected_tenant=; max-age=0; path=/'
    delete browser.__omOriginalFetch
  })

  async function savePerson(beforeResponse?: () => void) {
    browser.__omOriginalFetch = async () => {
      beforeResponse?.()
      return {
        status: 200,
        headers: new Headers({ 'x-om-operation': serializeOperationMetadata(operation('Edit person')) }),
      } as Response
    }
    await act(async () => {
      await apiFetch('/api/customers/people', { method: 'PUT' })
    })
  }

  it('keeps Undo when the same workspace resolves during the save', async () => {
    render(shell('user'))
    await savePerson(() => {
      window.dispatchEvent(new CustomEvent(ORGANIZATION_SCOPE_CHANGED_EVENT, { detail: north }))
    })
    expect(screen.getByRole('status')).toHaveTextContent('Edit person')
  })

  it('waits for confirmation before displaying or persisting an early response', async () => {
    render(shell('user'))
    await savePerson()
    expect(screen.queryByRole('status')).toBeNull()
    expect(Object.keys(window.localStorage).some((key) => key.includes('last-operations'))).toBe(false)
    act(() => emitOrganizationScopeChanged(north))
    expect(screen.getByRole('status')).toHaveTextContent('Edit person')
  })

  it.each(['om_selected_tenant', 'om_selected_org'])('discards a save without %s', async (cookie) => {
    document.cookie = `${cookie}=; max-age=0; path=/`
    render(shell('user'))
    await savePerson()
    act(() => emitOrganizationScopeChanged(north))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('discards an early response if the resolved organization differs', async () => {
    render(shell('user'))
    await savePerson()
    act(() => emitOrganizationScopeChanged(south))
    expect(screen.queryByRole('status')).toBeNull()
    act(() => emitOrganizationScopeChanged(north))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('discards a response when the user changes during the save', async () => {
    const view = render(shell('user'))
    await savePerson(() => view.rerender(shell('other-user')))
    act(() => emitOrganizationScopeChanged(north))
    expect(screen.queryByRole('status')).toBeNull()
    view.rerender(shell('user'))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('discards an early response when the guard unmounts', async () => {
    const view = render(shell('user'))
    await savePerson()
    view.unmount()
    render(shell('user'))
    act(() => emitOrganizationScopeChanged(north))
    expect(screen.queryByRole('status')).toBeNull()
  })
})
