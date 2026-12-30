import { createContainer } from 'awilix'
import { getProcessDiRegistrar, isProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { WMS_VENDOR_LOOKUP } from '@open-mercato/core/modules/wms/lib/integrationLabels'
import { register } from '../di'

describe('wms_customers DI registration', () => {
  it('is marked as process-safe and registers WMS_VENDOR_LOOKUP', () => {
    expect(isProcessDiRegistrar(register)).toBe(true)

    const root = createContainer()
    getProcessDiRegistrar(register)!(root)

    expect(root.hasRegistration(WMS_VENDOR_LOOKUP)).toBe(true)
  })
})
