import {
  crudFormExtensionHost,
  defineModuleExtensionPoints,
} from '@open-mercato/shared/modules/widgets/extension-points'

/**
 * Extension hosts exposed by `customer_groups` to other modules.
 *
 * `customerGroupTermsForm` is consumed directly by `CustomerGroupTermsSection.tsx`
 * via `extensionPoints.hosts.customerGroupTermsForm` so module extension facts bind
 * the host (`bound: true`) without duplicating the spot id.
 *
 * `entityId` is dot-separated because `CrudForm` normalizes its colon-delimited
 * `entityId` prop (`customer_groups:customer_group_terms`) to
 * `customer_groups.customer_group_terms` when deriving the spot id and component
 * replacement handle.
 */
export const extensionPoints = defineModuleExtensionPoints({
  moduleId: 'customer_groups',
  hosts: {
    customerGroupTermsForm: crudFormExtensionHost({
      entityId: 'customer_groups.customer_group_terms',
      spotId: 'crud-form:customer_groups.customer_group_terms',
      source: 'components/CustomerGroupTermsSection.tsx',
    }),
  },
})

export default extensionPoints
