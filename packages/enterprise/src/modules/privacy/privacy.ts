import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'privacy.requests',
      retentionPolicy: {
        mode: 'operational',
        reason: 'The privacy retention sweep clears aged intake IPs and closed-case subject links while preserving a minimized request ledger.',
      },
      subjectKinds: ['auth:user', 'customers:person', 'customer_accounts:user'],
      tables: ['privacy_requests'],
      handler: 'privacyRequestsPrivacyHandler',
      eraseMode: 'anonymize',
      identifierKinds: ['user_id', 'portal_user_id', 'person_id'],
    },
  ],
  exemptTables: {
    privacy_request_actions: {
      reason: 'Minimized action-confirmation and dispatch accountability records; target_subject is encrypted and scrubbed on expiry/retention',
    },
    privacy_request_events: {
      reason: 'Minimized decision history with actor/decision codes only; no source IP, raw lookups, tokens, or free-form personal data',
    },
    privacy_governance_plans: {
      reason: 'Short-lived governance preview tokens and redacted policy/inventory digests for retention and tenant purge; never stores subject lookup input',
    },
    privacy_governance_operations: {
      reason: 'Enterprise governance operation ledger for retention and tenant purge with redacted counts, worker leases, and unresolved-store codes; no subject lookup input and no foreign key to tenants',
    },
  },
  tenantPurge: {
    privacy_governance_operations: {
      kind: 'retained_evidence',
      reason: 'Instance governance operation ledger retaining purge status, worker leases, redacted counters, and unresolved-store codes.',
    },
    privacy_governance_plans: {
      kind: 'retained_evidence',
      reason: 'Short-lived governance preview token and policy/inventory digest ledger linked from privacy_governance_operations.',
    },
  },
}

export default privacy
