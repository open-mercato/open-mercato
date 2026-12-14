import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    resources_resource_activities: {
      reason: 'Operational resource activity records (staff author_user_id reference only); no natural-person subject linkage.',
    },
    resources_resource_comments: {
      reason: 'Operational resource comments (staff author_user_id reference only); no natural-person subject linkage.',
    },
    resources_resource_tag_assignments: {
      reason: 'Resource-to-tag taxonomy assignments; no personal data.',
    },
    resources_resource_tags: {
      reason: 'Resource tag definitions and display metadata; no personal data.',
    },
    resources_resource_types: {
      reason: 'Resource type configuration and display metadata; no personal data.',
    },
    resources_resources: {
      reason: 'Physical and bookable resource master records, capacities, and availability rule-set references; no personal data.',
    },
  },
}

export default privacy
