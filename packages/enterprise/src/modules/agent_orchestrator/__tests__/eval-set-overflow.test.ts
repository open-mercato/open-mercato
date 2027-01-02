const mockFreezeManifest = jest.fn()

jest.mock('../lib/eval/manifest', () => {
  class EvalSetTooLargeError extends Error {
    constructor(readonly bytes: number, readonly maxBytes: number) {
      super('too large')
    }
  }
  return { EvalSetTooLargeError, freezeManifest: (...args: unknown[]) => mockFreezeManifest(...args) }
})

import type { EntityManager } from '@mikro-orm/postgresql'
import { findEvalSetOverflow } from '../lib/eval/evalSetOverflow'
import { EvalSetTooLargeError } from '../lib/eval/manifest'

const em = {} as EntityManager
const scope = { tenantId: 'tenant', organizationId: 'org' }

describe('findEvalSetOverflow', () => {
  beforeEach(() => mockFreezeManifest.mockReset())

  it('returns nothing when the approved cases fit', async () => {
    mockFreezeManifest.mockResolvedValue({})
    await expect(findEvalSetOverflow(em, scope, 'agent')).resolves.toBeNull()
    expect(mockFreezeManifest).toHaveBeenCalledWith(em, scope, { agentId: 'agent' })
  })

  it('reports the size when the set is over the limit', async () => {
    mockFreezeManifest.mockRejectedValue(new EvalSetTooLargeError(6000000, 5242880))
    await expect(findEvalSetOverflow(em, scope, 'agent')).resolves.toEqual({ bytes: 6000000, maxBytes: 5242880 })
  })

  it('never fails the approval on another error', async () => {
    mockFreezeManifest.mockRejectedValue(new Error('rubric library unavailable'))
    await expect(findEvalSetOverflow(em, scope, 'agent')).resolves.toBeNull()
  })
})
