import type { EntityManager } from '@mikro-orm/postgresql'
import { createActorRetentionPrivacyHandler } from '@open-mercato/shared/modules/privacy-actor-retention'
import { InventoryMovement, PutawayTask, SalesOrderWarehouseAssignment } from '../data/entities'

export function createActorPrivacyHandler(em: EntityManager) {
  return createActorRetentionPrivacyHandler([
    {
      table: 'wms_inventory_movements',
      count: (scope, actorId) => em.count(InventoryMovement, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        performedBy: actorId,
      }),
    },
    {
      table: 'wms_putaway_tasks',
      count: (scope, actorId) => em.count(PutawayTask, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        assignedTo: actorId,
      }),
    },
    {
      table: 'wms_sales_order_warehouse_assignments',
      count: (scope, actorId) => em.count(SalesOrderWarehouseAssignment, {
        tenantId: scope.tenantId,
        ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
        assignedBy: actorId,
      }),
    },
  ])
}
