import type { ModuleEncryptionMap } from '@open-mercato/shared/modules/encryption'

export const defaultEncryptionMaps: ModuleEncryptionMap[] = [
  {
    entityId: 'staff:staff_leave_request',
    fields: [
      { field: 'note' },
      { field: 'decision_comment' },
      { field: 'unavailability_reason_value' },
    ],
  },
  {
    entityId: 'staff:staff_support_ticket',
    fields: [
      { field: 'customer_request_snapshot' },
      { field: 'customer_snapshot' },
    ],
  },
  {
    entityId: 'staff:staff_team_member_address',
    fields: [
      { field: 'name' },
      { field: 'purpose' },
      { field: 'company_name' },
      { field: 'address_line1' },
      { field: 'address_line2' },
      { field: 'city' },
      { field: 'region' },
      { field: 'postal_code' },
      { field: 'country' },
      { field: 'building_number' },
      { field: 'flat_number' },
      { field: 'coordinates' },
    ],
  },
  {
    entityId: 'staff:staff_team_member_comment',
    fields: [
      { field: 'body' },
    ],
  },
  {
    entityId: 'staff:staff_team_member_activity',
    fields: [
      { field: 'subject' },
      { field: 'body' },
    ],
  },
  {
    entityId: 'staff:staff_team_member_job_history',
    fields: [
      { field: 'name' },
      { field: 'company_name' },
      { field: 'description' },
    ],
  },
  {
    entityId: 'staff:staff_time_task',
    fields: [
      { field: 'title' },
      { field: 'description' },
    ],
  },
  {
    entityId: 'staff:staff_time_task_comment',
    fields: [
      { field: 'body' },
      { field: 'author_display_snapshot' },
    ],
  },
  {
    entityId: 'staff:staff_time_project',
    fields: [
      { field: 'customer_snapshot' },
    ],
  },
  {
    entityId: 'staff:staff_time_report',
    fields: [
      { field: 'customer_snapshot' },
    ],
  },
]

export default defaultEncryptionMaps
