import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [{
    id: 'wms.staff_attribution',
    retentionPolicy: {
      mode: 'controller_managed',
      reason: 'Warehouse records retain actor attribution for stock reconciliation and fulfillment accountability.',
    },
    subjectKinds: ['auth:user'],
    identifierKinds: ['user_id'],
    tables: ['wms_inventory_movements', 'wms_putaway_tasks', 'wms_sales_order_warehouse_assignments'],
    handler: 'wmsActorPrivacyHandler',
    eraseMode: 'anonymize',
    erasePhase: 'dependant',
    eraseOrder: 60,
    supportedEraseModes: ['anonymize', 'hard_delete'],
    capabilities: ['erase', 'retention'],
  }],
  exemptTables: {
    wms_asns: {
      reason: 'Inbound warehouse advance shipping notices, supplier references, and expected arrival metadata; logistics data with no natural-person personal data.',
    },
    wms_inventory_balances: {
      reason: 'Warehouse inventory on-hand, reserved, allocated, and available balances per SKU, location, and lot; no personal data.',
    },
    wms_inventory_lots: {
      reason: 'Warehouse inventory lot and batch tracking records with expiration metadata; no personal data.',
    },
    wms_inventory_reservations: {
      reason: 'Warehouse stock allocation reservations keyed by opaque source ID; no personal data.',
    },
    wms_product_inventory_profiles: {
      reason: 'Product and variant warehouse tracking policies and reorder thresholds; configuration only, no personal data.',
    },
    wms_receiving_lines: {
      reason: 'Warehouse ASN receiving quantities, QC status, and lot/serial tracking lines; no personal data.',
    },
    wms_warehouse_locations: {
      reason: 'Physical warehouse bin and storage location master data; no personal data.',
    },
    wms_warehouse_zones: {
      reason: 'Warehouse zone layout configuration and priorities; no personal data.',
    },
    wms_warehouses: {
      reason: 'Physical warehouse facility master records, codes, and facility addresses; no personal data.',
    },
  },
}

export default privacy
