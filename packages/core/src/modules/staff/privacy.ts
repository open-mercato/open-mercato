import type { PrivacyModuleDeclaration } from '@open-mercato/shared/modules/privacy'

export const privacy: PrivacyModuleDeclaration = {
  dataClasses: [
    {
      id: 'staff.team_members',
      retentionPolicy: {
        mode: 'controller_managed',
        reason: 'The controller sets staff record periods based on employment, payroll and recordkeeping needs.',
      },
      subjectKinds: ['staff:team_member', 'auth:user', 'customers:person', 'customer_accounts:user'],
      identifierKinds: ['team_member_id', 'user_id', 'person_id', 'portal_user_id', 'email'],
      tables: [
        'staff_team_members',
        'staff_team_member_addresses',
        'staff_team_member_job_histories',
        'staff_team_member_comments',
        'staff_team_member_activities',
        'staff_timesheet_preferences',
        'staff_time_project_members',
        'staff_time_entry_tags',
        'staff_leave_requests',
        'staff_time_entries',
        'staff_time_entry_segments',
        'staff_time_report_entries',
        'staff_time_report_events',
        'staff_time_reports',
        'staff_support_tickets',
        'staff_time_task_comments',
      ],
      handler: 'staffPrivacyHandler',
      eraseMode: 'anonymize',
      erasePhase: 'dependant',
      eraseOrder: 50,
      supportedEraseModes: ['anonymize', 'hard_delete'],
      capabilities: ['export', 'erase'],
    },
  ],
  exemptTables: {
    staff_teams: {
      reason: 'Organizational team catalog; no personal data.',
    },
    staff_team_roles: {
      reason: 'Role taxonomy catalog; no personal data.',
    },
    staff_support_routing_rules: {
      reason: 'Support category-to-project routing configuration; no personal data.',
    },
    staff_time_projects: {
      reason: 'Project definitions for time tracking; customer_id is an account reference.',
    },
    staff_time_report_projects: {
      reason: 'Join table linking time reports to projects; no personal data.',
    },
    staff_time_tags: {
      reason: 'Organization time-tracking tag catalog; no personal data.',
    },
    staff_time_tasks: {
      reason: 'Work-item records; customer reporter copies live on staff_support_tickets and staff_time_task_comments.',
    },
    staff_time_task_statuses: {
      reason: 'Per-project task board status definitions; no personal data.',
    },
    staff_time_task_tags: {
      reason: 'Join table linking tasks to tags; no personal data.',
    },
  },
}

export default privacy
