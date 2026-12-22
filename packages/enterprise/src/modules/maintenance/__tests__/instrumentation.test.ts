const mockEnsureMaintenanceGatesRegistered = jest.fn()

jest.mock('../di', () => ({
  ensureMaintenanceGatesRegistered: () => mockEnsureMaintenanceGatesRegistered(),
}))

import { register } from '../instrumentation'

describe('maintenance instrumentation hook', () => {
  beforeEach(() => {
    mockEnsureMaintenanceGatesRegistered.mockReset()
  })

  it('registers maintenance gates when invoked', () => {
    register()
    expect(mockEnsureMaintenanceGatesRegistered).toHaveBeenCalledTimes(1)
  })
})
