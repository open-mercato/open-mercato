import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { WMS_VENDOR_LOOKUP } from '@open-mercato/core/modules/wms/lib/integrationLabels'
import { wmsCustomerVendorLookup } from './lib/vendorLookup'

export function register(container: AppContainer): void {
  container.register({
    [WMS_VENDOR_LOOKUP]: asValue(wmsCustomerVendorLookup),
  })
}

defineProcessDiRegistrar(register)
