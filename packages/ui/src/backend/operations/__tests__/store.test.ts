/**
 * @jest-environment jsdom
 */

import * as React from 'react'
import { act, render, screen } from '@testing-library/react'
import {
  coalesceLastOperations,
  dismissOperation,
  getLastOperation,
  getOperationStorageKey,
  markUndoRefused,
  markUndoSuccess,
  pushOperation,
  clearAllOperations,
  operationStackConstants,
  setOperationOwner,
  useOperationStorageKey,
  useRefusedUndoTokens,
} from '../store'
import { workspaceStorageKey } from '../../utils/workspaceStorage'

const scope = { tenantId: 'tenant', organizationId: 'organization' }
const storageKey = workspaceStorageKey('last-operations:v1', 'user', scope)!

beforeEach(() => {
  setOperationOwner('user', scope)
})

function makeMeta(id: string, undoToken: string, commandId = 'customers.companies.delete') {
  return {
    id,
    undoToken,
    commandId,
    actionLabel: 'Delete company',
    resourceKind: 'customers.company',
    resourceId: id,
    executedAt: new Date().toISOString(),
  }
}

describe('operations store — bulk coalesce', () => {
  beforeEach(() => {
    clearAllOperations()
  })

  it('replaces the last N entries with a single synthetic bulk entry', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))
    pushOperation(makeMeta('op-3', 'tk-3'))

    coalesceLastOperations(3, {
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 3 companies',
    })

    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(1)
    const synthetic = state.stack[0]
    expect(synthetic.bulkUndoTokens).toEqual(['tk-1', 'tk-2', 'tk-3'])
    expect(synthetic.bulkCount).toBe(3)
    expect(synthetic.actionLabel).toBe('Delete 3 companies')
  })

  it('is a no-op when count is 1 or less', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    coalesceLastOperations(1, { commandId: 'customers.companies.delete' })
    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(1)
    expect(state.stack[0].bulkUndoTokens).toBeUndefined()
  })

  it('refuses to coalesce when commandIds in the tail do not match', () => {
    pushOperation(makeMeta('op-1', 'tk-1', 'customers.companies.delete'))
    pushOperation(makeMeta('op-2', 'tk-2', 'customers.people.delete'))

    coalesceLastOperations(2, { commandId: 'customers.companies.delete' })
    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(2)
    expect(state.stack[1].bulkUndoTokens).toBeUndefined()
  })

  it('preserves earlier entries that fall outside the coalesce window', () => {
    pushOperation(makeMeta('earlier', 'tk-earlier', 'customers.deals.update'))
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))

    coalesceLastOperations(2, {
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 2 companies',
    })

    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(2)
    expect(state.stack[0].id).toBe('earlier')
    expect(state.stack[1].bulkCount).toBe(2)
  })
})

describe('markUndoSuccess — bulk-aware', () => {
  beforeEach(() => {
    clearAllOperations()
  })

  it('removes a bulk entry when ALL of its bulkUndoTokens match', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))
    coalesceLastOperations(2, {
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 2 companies',
    })

    markUndoSuccess(['tk-1', 'tk-2'])
    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(0)
    expect(state.undone).toHaveLength(1)
    expect(state.undone[0].bulkUndoTokens).toEqual(['tk-1', 'tk-2'])
  })

  it('splits a bulk entry on partial undo, keeping the unconsumed tokens on the stack', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))
    pushOperation(makeMeta('op-3', 'tk-3'))
    coalesceLastOperations(3, {
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 3 companies',
    })

    markUndoSuccess(['tk-2', 'tk-3'])
    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(1)
    expect(state.stack[0].bulkUndoTokens).toEqual(['tk-1'])
    expect(state.stack[0].bulkCount).toBe(1)
    expect(state.undone).toHaveLength(1)
    expect(state.undone[0].bulkUndoTokens).toEqual(['tk-2', 'tk-3'])
    expect(state.undone[0].bulkCount).toBe(2)
  })

  it('coalesce assigns a synthetic id distinct from the source operations', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))
    coalesceLastOperations(2, {
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 2 companies',
    })

    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack[0].id).not.toBe('op-1')
    expect(state.stack[0].id).not.toBe('op-2')
    expect(state.stack[0].id).toMatch(/^bulk:/)
    expect(state.stack[0].undoToken).toMatch(/^bulk:/)
  })

  it('accepts a single string for legacy callers', () => {
    pushOperation(makeMeta('op-solo', 'tk-solo'))
    markUndoSuccess('tk-solo')
    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(0)
  })
})

describe('banner dismissal includes earlier operations (#8865)', () => {
  beforeEach(() => {
    clearAllOperations()
  })

  it('does not expose older operations after dismissing the latest entry', () => {
    pushOperation(makeMeta('older', 'older-token'))
    pushOperation(makeMeta('latest', 'latest-token'))

    dismissOperation('latest-token', { includeEarlier: true })

    expect(getLastOperation()).toBeNull()
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual({ stack: [], undone: [], refusedUndoTokens: [] })
  })

  it('preserves a newer operation when an earlier banner timer fires', () => {
    pushOperation(makeMeta('older', 'older-token'))
    pushOperation(makeMeta('displayed', 'displayed-token'))
    pushOperation(makeMeta('newer', 'newer-token'))

    dismissOperation('displayed-token', { includeEarlier: true })

    expect(getLastOperation()?.id).toBe('newer')
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toMatchObject({
      stack: [{ id: 'newer' }],
      undone: [],
    })
  })

  it('preserves a newer bulk entry when an earlier member timer fires', () => {
    pushOperation(makeMeta('displayed', 'displayed-token'))
    pushOperation(makeMeta('newer', 'newer-token'))
    coalesceLastOperations(2)
    const batch = getLastOperation()

    dismissOperation('displayed-token', { includeEarlier: true })

    expect(getLastOperation()).toEqual(batch)
    expect(getLastOperation()?.bulkUndoTokens).toEqual(['displayed-token', 'newer-token'])
  })

  it('leaves history unchanged when the displayed operation has already been removed', () => {
    pushOperation(makeMeta('retained', 'retained-token'))

    dismissOperation('missing-token', { includeEarlier: true })

    expect(getLastOperation()?.id).toBe('retained')
  })

  it('dismisses a coalesced batch and prior history without adding redo candidates', () => {
    pushOperation(makeMeta('older', 'older-token'))
    pushOperation(makeMeta('first', 'first-token'))
    pushOperation(makeMeta('second', 'second-token'))
    coalesceLastOperations(2)
    const batchToken = getLastOperation()!.undoToken

    dismissOperation(batchToken, { includeEarlier: true })

    expect(getLastOperation()).toBeNull()
    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toEqual({ stack: [], undone: [], refusedUndoTokens: [] })
  })

  it('retains existing redo history', () => {
    pushOperation(makeMeta('undone', 'undone-token'))
    pushOperation(makeMeta('latest', 'latest-token'))
    markUndoSuccess('undone-token')

    dismissOperation('latest-token', { includeEarlier: true })

    expect(JSON.parse(window.localStorage.getItem(storageKey)!)).toMatchObject({
      stack: [],
      undone: [{ id: 'undone' }],
    })
  })
})

describe('dismissOperation — auto-dismiss without redo pollution', () => {
  beforeEach(() => {
    clearAllOperations()
  })

  it('removes a single entry from the stack without adding it to the undone list', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))

    dismissOperation('tk-2')

    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(1)
    expect(state.stack[0].undoToken).toBe('tk-1')
    expect(state.undone).toHaveLength(0)
  })

  it('removes a bulk entry from the stack when ALL of its bulkUndoTokens are dismissed', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))
    coalesceLastOperations(2, {
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 2 companies',
    })

    const before = JSON.parse(window.localStorage.getItem(storageKey)!)
    const bulkToken = before.stack[0].undoToken as string

    dismissOperation(bulkToken)

    const after = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(after.stack.find((entry: { undoToken: string }) => entry.undoToken === bulkToken)).toBeUndefined()
    expect(after.undone).toHaveLength(0)
  })

  it('splits a bulk entry on partial dismissal without populating undone', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))
    pushOperation(makeMeta('op-2', 'tk-2'))
    pushOperation(makeMeta('op-3', 'tk-3'))
    coalesceLastOperations(3, {
      commandId: 'customers.companies.delete',
      actionLabel: 'Delete 3 companies',
    })

    dismissOperation(['tk-2', 'tk-3'])

    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(1)
    expect(state.stack[0].bulkUndoTokens).toEqual(['tk-1'])
    expect(state.stack[0].bulkCount).toBe(1)
    expect(state.undone).toHaveLength(0)
  })

  it('is a no-op when the token does not match any entry', () => {
    pushOperation(makeMeta('op-1', 'tk-1'))

    dismissOperation('tk-missing')

    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toHaveLength(1)
    expect(state.stack[0].undoToken).toBe('tk-1')
    expect(state.undone).toHaveLength(0)
  })

  it('exports the auto-dismiss timeout via operationStackConstants', () => {
    expect(operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBeGreaterThan(0)
    expect(operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS)
      .toBeLessThan(operationStackConstants.LAST_OPERATION_TTL_MS)
  })
})

describe('LAST_OPERATION_AUTO_DISMISS_MS — env override (NEXT_PUBLIC_OM_UNDO_BANNER_TIMEOUT_MS)', () => {
  const originalValue = process.env.NEXT_PUBLIC_OM_UNDO_BANNER_TIMEOUT_MS

  afterEach(() => {
    if (originalValue === undefined) {
      delete process.env.NEXT_PUBLIC_OM_UNDO_BANNER_TIMEOUT_MS
    } else {
      process.env.NEXT_PUBLIC_OM_UNDO_BANNER_TIMEOUT_MS = originalValue
    }
    jest.resetModules()
  })

  function loadStoreWithEnv(envValue: string | undefined): typeof import('../store') {
    if (envValue === undefined) {
      delete process.env.NEXT_PUBLIC_OM_UNDO_BANNER_TIMEOUT_MS
    } else {
      process.env.NEXT_PUBLIC_OM_UNDO_BANNER_TIMEOUT_MS = envValue
    }
    let mod: typeof import('../store') | undefined
    jest.isolateModules(() => {
      mod = jest.requireActual('../store')
    })
    if (!mod) throw new Error('failed to load store module')
    return mod
  }

  it('defaults to 10_000 ms when the env var is unset', () => {
    const mod = loadStoreWithEnv(undefined)
    expect(mod.operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBe(10_000)
  })

  it('defaults to 10_000 ms when the env var is an empty string', () => {
    const mod = loadStoreWithEnv('')
    expect(mod.operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBe(10_000)
  })

  it('uses the configured env value when it is a positive integer', () => {
    const mod = loadStoreWithEnv('20000')
    expect(mod.operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBe(20_000)
  })

  it('floors a positive non-integer to an integer ms value', () => {
    const mod = loadStoreWithEnv('7500.9')
    expect(mod.operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBe(7_500)
  })

  it('falls back to the default when the env value is non-numeric', () => {
    const mod = loadStoreWithEnv('not-a-number')
    expect(mod.operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBe(10_000)
  })

  it('falls back to the default when the env value is zero', () => {
    const mod = loadStoreWithEnv('0')
    expect(mod.operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBe(10_000)
  })

  it('falls back to the default when the env value is negative', () => {
    const mod = loadStoreWithEnv('-1000')
    expect(mod.operationStackConstants.LAST_OPERATION_AUTO_DISMISS_MS).toBe(10_000)
  })
})

describe('markUndoRefused', () => {
  beforeEach(() => clearAllOperations())

  it('persists refusal without creating a redo candidate', () => {
    pushOperation(makeMeta('stale', 'stale-token'))
    markUndoRefused('stale-token', storageKey)
    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack).toEqual([])
    expect(state.undone).toEqual([])
    expect(state.refusedUndoTokens).toEqual(['stale-token'])
    pushOperation(makeMeta('fresh', 'fresh-token'))
    const afterPush = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(afterPush.refusedUndoTokens).toEqual(['stale-token'])
    clearAllOperations()
    expect(JSON.parse(window.localStorage.getItem(storageKey)!).refusedUndoTokens).toEqual([])
  })

  it('removes only the refused token from a bulk operation', () => {
    pushOperation(makeMeta('first', 'first-token'))
    pushOperation(makeMeta('second', 'second-token'))
    coalesceLastOperations(2)
    markUndoRefused('second-token', storageKey)
    const state = JSON.parse(window.localStorage.getItem(storageKey)!)
    expect(state.stack[0].bulkUndoTokens).toEqual(['first-token'])
    expect(state.undone).toEqual([])
  })

  it('retires a late refusal in the workspace that initiated the undo', () => {
    pushOperation(makeMeta('stale', 'stale-token'))
    const initiatingWorkspace = getOperationStorageKey()

    const otherScope = { ...scope, organizationId: 'other-organization' }
    setOperationOwner('user', otherScope)
    clearAllOperations()
    pushOperation(makeMeta('current', 'current-token'))
    markUndoRefused('stale-token', initiatingWorkspace)

    const otherKey = workspaceStorageKey('last-operations:v1', 'user', otherScope)!
    expect(JSON.parse(window.localStorage.getItem(otherKey)!).refusedUndoTokens).toEqual([])
    expect(getLastOperation()?.undoToken).toBe('current-token')

    setOperationOwner('user', scope)
    expect(getLastOperation()).toBeNull()
    expect(JSON.parse(window.localStorage.getItem(storageKey)!).refusedUndoTokens).toEqual(['stale-token'])
  })

  it('keeps useOperationStorageKey null until setOperationOwner hydrates persisted refusals even when scope cookies exist', () => {
    markUndoRefused('stale-token', storageKey)
    document.cookie = 'om_selected_tenant=tenant; path=/'
    document.cookie = 'om_selected_org=organization; path=/'
    try {
      setOperationOwner('user', { tenantId: null, organizationId: null })

      function Probe() {
        const key = useOperationStorageKey()
        const refused = useRefusedUndoTokens()
        return React.createElement('div', { 'data-testid': 'probe' }, `${key ?? 'null'}|${refused.join(',')}`)
      }

      render(React.createElement(Probe))
      expect(getOperationStorageKey()).toBe(storageKey)
      expect(screen.getByTestId('probe').textContent).toBe('null|')

      act(() => setOperationOwner('user', scope))
      expect(screen.getByTestId('probe').textContent).toBe(`${storageKey}|stale-token`)
    } finally {
      document.cookie = 'om_selected_tenant=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
      document.cookie = 'om_selected_org=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/'
    }
  })
})
