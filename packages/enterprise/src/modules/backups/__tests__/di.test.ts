import { createContainer } from 'awilix'
import { getProcessDiRegistrar, isProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { register } from '../di'

describe('backups DI registration', () => {
  const originalEnv = { ...process.env }

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('is marked as process-safe and registers rotationProtectionService only when commercial rights are attested', () => {
    expect(isProcessDiRegistrar(register)).toBe(true)

    delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    delete process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS
    delete process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED

    const disabledRoot = createContainer()
    getProcessDiRegistrar(register)!(disabledRoot)
    expect(disabledRoot.hasRegistration('rotationProtectionService')).toBe(false)

    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    process.env.OM_ENABLE_ENTERPRISE_MODULES_BACKUPS = 'true'
    process.env.OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED = 'true'

    const enabledRoot = createContainer()
    getProcessDiRegistrar(register)!(enabledRoot)
    expect(enabledRoot.hasRegistration('rotationProtectionService')).toBe(true)
  })
})
