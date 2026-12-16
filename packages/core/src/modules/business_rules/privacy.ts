import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [],
  exemptTables: {
    business_rules: {
      reason: 'Tenant business-rule definitions and expressions (staff created_by/updated_by references only); no subject personal data.',
    },
    rule_execution_logs: {
      reason: 'Operational rule-execution logs age-bounded under the operational retention pruner; no direct subject erasure.',
    },
    rule_set_members: {
      reason: 'Configuration join mapping business rules to rule sets; no personal data.',
    },
    rule_sets: {
      reason: 'Tenant rule-set grouping configuration (staff created_by/updated_by references only); no subject personal data.',
    },
  },
}

export default privacy
