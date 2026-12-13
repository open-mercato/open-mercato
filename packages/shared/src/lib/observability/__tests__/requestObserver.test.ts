import { getRequestScopeSlot, peekRequestScopeSlot, runInOwnedRequestScope, runInRequestScope } from '../../di/request-scope'
import {
  finishObservedRequest,
  hasRequestObserver,
  readRequestObserverErrorCount,
  registerRequestObserver,
  startObservedRequest,
} from '../requestObserver'

describe('request observer seam', () => {
  it('returns null and allocates no handle when nothing is registered', () => {
    expect(hasRequestObserver()).toBe(false)
    expect(startObservedRequest()).toBeNull()
    expect(() => finishObservedRequest(null, 'GET', '/x', 200)).not.toThrow()
  })

  it('delegates to the registrant and isolates its exceptions', () => {
    const finished: unknown[][] = []
    const dispose = registerRequestObserver({
      startRequest: () => ({ finish: (...args) => { finished.push(args) } }),
    })
    try {
      const handle = startObservedRequest()
      finishObservedRequest(handle, 'POST', '/api/things', 201)
      finishObservedRequest(handle, 'GET', '/api/things', 200, 'tenant-1')
      expect(finished).toEqual([['POST', '/api/things', 201, null], ['GET', '/api/things', 200, 'tenant-1']])
    } finally {
      dispose()
    }
    expect(hasRequestObserver()).toBe(false)

    const before = readRequestObserverErrorCount()
    const disposeThrowing = registerRequestObserver({
      startRequest: () => {
        throw new Error('start failed')
      },
    })
    try {
      expect(startObservedRequest()).toBeNull()
    } finally {
      disposeThrowing()
    }
    finishObservedRequest({ finish: () => { throw new Error('finish failed') } }, 'GET', '/x', 500)
    expect(readRequestObserverErrorCount() - before).toBe(2)
  })
})

describe('peekRequestScopeSlot', () => {
  const slot = Symbol('peek-probe')

  it('never creates a slot', async () => {
    expect(peekRequestScopeSlot(slot)).toBeNull()
    expect(runInRequestScope(() => peekRequestScopeSlot(slot))).toBeNull()
    await runInOwnedRequestScope(async () => {
      expect(peekRequestScopeSlot(slot)).toBeNull()
      expect(peekRequestScopeSlot(slot)).toBeNull()
      const created = getRequestScopeSlot(slot, () => ({ value: 1 }))
      expect(peekRequestScopeSlot(slot)).toBe(created)
    })
  })
})
