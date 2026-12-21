import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'planner.member_rules',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'Availability rules follow the team member’s scheduling needs.',
      },
      subjectKinds: ['staff:team_member'],
      identifierKinds: ['team_member_id'],
      tables: ['planner_availability_rules'],
      handler: 'plannerPrivacyHandler',
      eraseMode: 'delete',
      erasePhase: 'dependant',
      eraseOrder: 60,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    planner_availability_rule_sets: { reason: 'Reusable schedule rule-set templates; no personal data' },
  },
}

export default privacy
