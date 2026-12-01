import type { AssignmentLinkProvider, AssignmentLinkSpec } from '@open-mercato/core/modules/attachments/lib/assignment-link-spec'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

export const customerAttachmentAssignmentLinks: AssignmentLinkProvider = () => {
  const customers = getEntityIds(false).customers
  const specs: Record<string, AssignmentLinkSpec> = {}
  const entity = customers?.customer_entity
  if (entity) {
    specs[entity] = {
      readPolicies: [
        { route: 'customers/people', feature: 'customers.people.view', kind: 'person' },
        { route: 'customers/companies', feature: 'customers.companies.view', kind: 'company' },
      ],
      labelFields: ['display_name'],
      extraFields: ['kind'],
      buildHref: ({ id, field }) => {
        const kind = field('kind')?.toLowerCase()
        if (kind === 'company') return `/backend/customers/companies/${encodeURIComponent(id)}`
        if (kind === 'person') return `/backend/customers/people/${encodeURIComponent(id)}`
        return null
      },
    }
  }
  if (entity && customers.customer_person_profile) {
    specs[customers.customer_person_profile] = {
      readPolicies: [{ route: 'customers/people', feature: 'customers.people.view' }],
      labelFields: ['preferred_name'],
      extraFields: ['entity_id', 'first_name', 'last_name'],
      parent: { entityId: entity, table: 'customer_entities', foreignKey: 'entity_id', kind: 'person' },
      buildHref: ({ field }) => {
        const entityId = field('entity_id')
        return entityId ? `/backend/customers/people/${encodeURIComponent(entityId)}` : null
      },
    }
  }
  if (entity && customers.customer_company_profile) {
    specs[customers.customer_company_profile] = {
      readPolicies: [{ route: 'customers/companies', feature: 'customers.companies.view' }],
      labelFields: ['brand_name', 'legal_name'],
      extraFields: ['entity_id'],
      parent: { entityId: entity, table: 'customer_entities', foreignKey: 'entity_id', kind: 'company' },
      buildHref: ({ field }) => {
        const entityId = field('entity_id')
        return entityId ? `/backend/customers/companies/${encodeURIComponent(entityId)}` : null
      },
    }
  }
  if (customers?.customer_deal) {
    specs[customers.customer_deal] = {
      readPolicies: [{ route: 'customers/deals', feature: 'customers.deals.view' }],
      labelFields: ['title'],
      buildHref: ({ id }) => `/backend/customers/deals/${encodeURIComponent(id)}`,
    }
  }
  return specs
}
