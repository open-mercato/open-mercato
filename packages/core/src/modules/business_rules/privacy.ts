import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  operationalRetention: [
    {
      key: 'business_rules:retention-prune',
      name: 'Business rules execution log retention prune',
      description:
        'Prunes business rule execution logs past their retention window on an installation-wide daily schedule.',
      tables: ['rule_execution_logs'],
      envVars: ['OM_BUSINESS_RULES_RULE_EXECUTION_LOGS_RETENTION_DAYS'],
    },
  ],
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
