import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'property_management.bookings_and_leases',
      subjectKinds: ['customers:person', 'customer_accounts:user'],
      identifierKinds: ['person_id', 'portal_user_id'],
      tables: [
        'property_management_bookings',
        'property_management_leases',
        'property_management_lease_proposals',
        'property_management_sales_operations',
      ],
      handler: 'propertyManagementPrivacyHandler',
      eraseMode: 'anonymize',
    },
  ],
  exemptTables: {
    property_management_buildings: { reason: 'Building names, premises addresses and operating status describe facilities.' },
    property_management_building_managers: { reason: 'Building assignments retain staff user IDs as references.' },
    property_management_floors: { reason: 'Floor numbers, names and dimensions describe a building layout.' },
    property_management_spaces: { reason: 'Space names, purposes and geometry describe areas on a floor.' },
    property_management_units: { reason: 'Unit placement and catalog assignments describe bookable or leasable inventory.' },
    property_management_common_areas: { reason: 'Shared facility names, types and floor coordinates describe common areas.' },
    property_management_opening_hours: { reason: 'Weekday opening and closing times belong to a building.' },
    property_management_product_uses: { reason: 'Catalog configuration defines how a product can be used and billed.' },
    property_management_unit_product_periods: { reason: 'Dated product and price snapshots describe catalog assignments for units.' },
    property_management_settings: { reason: 'Organization settings select billing and cancellation defaults and reminder intervals.' },
    property_management_lease_reference_counters: { reason: 'Annual numbering sequences allocate lease references per organization.' },
    property_management_lease_versions: { reason: 'Versions snapshot lease products, rates, terms and billing document references.' },
    property_management_unavailabilities: { reason: 'Closure reasons and time windows describe a building, floor, space or unit.' },
  },
}

export default privacy
