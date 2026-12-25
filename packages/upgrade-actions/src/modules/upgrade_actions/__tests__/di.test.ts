const mockRegisterUpgradeActionsCompatibility = jest.fn()

jest.mock('@open-mercato/shared/modules/upgrade-actions-compatibility', () => ({
  registerUpgradeActionsCompatibility: (...args: unknown[]) => mockRegisterUpgradeActionsCompatibility(...args),
}))

import { createContainer } from 'awilix'
import {
  getProcessDiRegistrar,
  isProcessDiRegistrar,
  runProcessActivations,
} from '@open-mercato/shared/lib/di/process-registrar'
import { register } from '../di'

describe('upgrade_actions DI registration', () => {
  beforeEach(() => {
    mockRegisterUpgradeActionsCompatibility.mockClear()
  })

  it('is marked as process-safe and defers compatibility registration to process activation', () => {
    expect(isProcessDiRegistrar(register)).toBe(true)

    const root = createContainer()
    const processRegister = getProcessDiRegistrar(register)
    expect(processRegister).not.toBeNull()

    processRegister!(root)
    expect(mockRegisterUpgradeActionsCompatibility).not.toHaveBeenCalled()

    runProcessActivations(root)
    expect(mockRegisterUpgradeActionsCompatibility).toHaveBeenCalledTimes(1)
  })

  it('runs compatibility registration immediately in legacy mode', () => {
    register()
    expect(mockRegisterUpgradeActionsCompatibility).toHaveBeenCalledTimes(1)
  })
})
