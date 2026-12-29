import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorPrivacyHandler } from './lib/actorPrivacy'
import { asScopedService, defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { asFunction, asValue } from 'awilix'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { availabilityProviderRegistry } from '@open-mercato/shared/lib/availability'
import {
  InventoryBalance,
  InventoryLot,
  InventoryMovement,
  InventoryReservation,
  ProductInventoryProfile,
  Warehouse,
  WarehouseLocation,
  WarehouseZone,
} from './data/entities'
import { WMS_AVAILABILITY_PROVIDER_ID, wmsAvailabilityProvider } from './lib/availabilityProvider'
import { WmsReservationService } from './lib/wmsReservationService'
import { createWmsWarehouseLookupService } from './lib/primaryWarehousePolicy'
import { assertNoStockForCatalogDeletion } from './commands/interceptors'

function registerWithActivation(container: AppContainer, activate: (callback: () => void) => void) {
  container.register({
    wmsActorPrivacyHandler: asScopedService((scope) =>
      createActorPrivacyHandler(scope.resolve<EntityManager>('em')),
    ),
    wmsWarehouseLookupService: asScopedService((scope) =>
      createWmsWarehouseLookupService(scope.resolve<EntityManager>('em')),
    ),
    Warehouse: asValue(Warehouse),
    WarehouseZone: asValue(WarehouseZone),
    WarehouseLocation: asValue(WarehouseLocation),
    ProductInventoryProfile: asValue(ProductInventoryProfile),
    InventoryLot: asValue(InventoryLot),
    InventoryBalance: asValue(InventoryBalance),
    InventoryReservation: asValue(InventoryReservation),
    InventoryMovement: asValue(InventoryMovement),
    wmsReservationService: asFunction(() => new WmsReservationService()).scoped().proxy(),
    catalogDeleteStockGuard: asValue(assertNoStockForCatalogDeletion),
  })

  activate(() => {
    if (availabilityProviderRegistry.get(WMS_AVAILABILITY_PROVIDER_ID) !== wmsAvailabilityProvider) {
      availabilityProviderRegistry.register(wmsAvailabilityProvider)
    }
  })
}

export function register(container: AppContainer): void {
  registerWithActivation(container, (activate) => activate())
}

defineProcessDiRegistrar((container: AppContainer) => {
  registerWithActivation(container, (activate) => registerProcessActivation(container, activate))
}, { legacy: register })
