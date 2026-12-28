import { createContainer } from 'awilix'
import { getProcessDiRegistrar, isProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { register } from '../di'

describe('gus_regon DI registration', () => {
  it('is marked as process-safe and registers gusRegonHealthCheck', () => {
    expect(isProcessDiRegistrar(register)).toBe(true)

    const root = createContainer()
    getProcessDiRegistrar(register)!(root)

    expect(root.hasRegistration('gusRegonHealthCheck')).toBe(true)
  })
})
