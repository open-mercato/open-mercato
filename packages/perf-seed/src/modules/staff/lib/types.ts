import {
  PERF_TIERS,
  SEED_PERF_EXIT,
  type BatchRange,
  type CustomFieldDefIndex,
  type CustomFieldDefInfo,
  type CustomFieldDraft,
  type PerfManifestBase,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type PerfTier,
  type SeedIdentityBase,
  type SeedPerfExitCode,
  type SeedScope,
  type SeedStateFile,
  type SqlRow,
  type SqlValue,
  type TableSchemaInfo,
} from '@open-mercato/shared/lib/perfSeed'
import type { StaffPerfProfile, StaffPerfProfileId } from './profile'

export {
  PERF_TIERS,
  SEED_PERF_EXIT,
  type BatchRange,
  type CustomFieldDefIndex,
  type CustomFieldDefInfo,
  type CustomFieldDraft,
  type PerfManifestBase,
  type PerfSeedDatabase,
  type PerfSeedDb,
  type PerfTier,
  type SeedIdentityBase,
  type SeedPerfExitCode,
  type SeedScope,
  type SeedStateFile,
  type SqlRow,
  type SqlValue,
  type TableSchemaInfo,
}

export const STAFF_SETUP_TABLES = [
  'staff_teams',
  'staff_team_roles',
  'staff_time_tags',
  'staff_time_projects',
  'staff_time_task_statuses',
  'staff_support_routing_rules',
] as const

export const STAFF_MEMBER_BATCH_TABLES = [
  'staff_team_members',
  'staff_team_member_addresses',
  'staff_team_member_job_histories',
  'staff_team_member_comments',
  'staff_team_member_activities',
  'staff_leave_requests',
  'staff_time_project_members',
  'staff_timesheet_preferences',
] as const

export const STAFF_TASK_BATCH_TABLES = [
  'staff_time_tasks',
  'staff_support_tickets',
  'staff_time_task_tags',
  'staff_time_task_comments',
] as const

export const STAFF_ENTRY_BATCH_TABLES = [
  'staff_time_entries',
  'staff_time_entry_segments',
  'staff_time_entry_tags',
] as const

export const STAFF_REPORT_BATCH_TABLES = [
  'staff_time_reports',
  'staff_time_report_projects',
  'staff_time_report_entries',
  'staff_time_report_events',
] as const

export const STAFF_SEED_TABLES = [
  ...STAFF_SETUP_TABLES,
  ...STAFF_MEMBER_BATCH_TABLES,
  ...STAFF_TASK_BATCH_TABLES,
  ...STAFF_ENTRY_BATCH_TABLES,
  ...STAFF_REPORT_BATCH_TABLES,
] as const

export const ALL_STAFF_INSPECT_TABLES = [
  ...STAFF_SEED_TABLES,
  'custom_field_values',
] as const

export type StaffSetupTable = (typeof STAFF_SETUP_TABLES)[number]
export type StaffMemberBatchTable = (typeof STAFF_MEMBER_BATCH_TABLES)[number]
export type StaffTaskBatchTable = (typeof STAFF_TASK_BATCH_TABLES)[number]
export type StaffEntryBatchTable = (typeof STAFF_ENTRY_BATCH_TABLES)[number]
export type StaffReportBatchTable = (typeof STAFF_REPORT_BATCH_TABLES)[number]
export type StaffSeedTable = (typeof STAFF_SEED_TABLES)[number]

export const STAFF_MANIFEST_COUNT_KEYS = [
  ...STAFF_SEED_TABLES,
  'custom_field_values',
] as const

export type StaffManifestCountKey = (typeof STAFF_MANIFEST_COUNT_KEYS)[number]
export type StaffManifestCounts = Record<StaffManifestCountKey, number>

export function emptyStaffManifestCounts(): StaffManifestCounts {
  return {
    staff_teams: 0,
    staff_team_roles: 0,
    staff_time_tags: 0,
    staff_time_projects: 0,
    staff_time_task_statuses: 0,
    staff_support_routing_rules: 0,
    staff_team_members: 0,
    staff_team_member_addresses: 0,
    staff_team_member_job_histories: 0,
    staff_team_member_comments: 0,
    staff_team_member_activities: 0,
    staff_leave_requests: 0,
    staff_time_project_members: 0,
    staff_timesheet_preferences: 0,
    staff_time_tasks: 0,
    staff_support_tickets: 0,
    staff_time_task_tags: 0,
    staff_time_task_comments: 0,
    staff_time_entries: 0,
    staff_time_entry_segments: 0,
    staff_time_entry_tags: 0,
    staff_time_reports: 0,
    staff_time_report_projects: 0,
    staff_time_report_entries: 0,
    staff_time_report_events: 0,
    custom_field_values: 0,
  }
}

export const ENCRYPTION_ENTITY_BY_TABLE: Record<StaffSeedTable, string> = {
  staff_teams: 'staff:staff_team',
  staff_team_roles: 'staff:staff_team_role',
  staff_time_tags: 'staff:staff_time_tag',
  staff_time_projects: 'staff:staff_time_project',
  staff_time_task_statuses: 'staff:staff_time_task_status',
  staff_support_routing_rules: 'staff:staff_support_routing_rule',
  staff_team_members: 'staff:staff_team_member',
  staff_team_member_addresses: 'staff:staff_team_member_address',
  staff_team_member_job_histories: 'staff:staff_team_member_job_history',
  staff_team_member_comments: 'staff:staff_team_member_comment',
  staff_team_member_activities: 'staff:staff_team_member_activity',
  staff_leave_requests: 'staff:staff_leave_request',
  staff_time_project_members: 'staff:staff_time_project_member',
  staff_timesheet_preferences: 'staff:staff_timesheet_preference',
  staff_time_tasks: 'staff:staff_time_task',
  staff_support_tickets: 'staff:staff_support_ticket',
  staff_time_task_tags: 'staff:staff_time_task_tag',
  staff_time_task_comments: 'staff:staff_time_task_comment',
  staff_time_entries: 'staff:staff_time_entry',
  staff_time_entry_segments: 'staff:staff_time_entry_segment',
  staff_time_entry_tags: 'staff:staff_time_entry_tag',
  staff_time_reports: 'staff:staff_time_report',
  staff_time_report_projects: 'staff:staff_time_report_project',
  staff_time_report_entries: 'staff:staff_time_report_entry',
  staff_time_report_events: 'staff:staff_time_report_event',
}

export const STAFF_JSONB_COLUMNS: Record<string, ReadonlySet<string>> = {
  staff_team_members: new Set(['role_ids', 'tags']),
  staff_time_projects: new Set(['customer_snapshot']),
  staff_support_tickets: new Set(['customer_snapshot', 'category_snapshot', 'customer_request_snapshot']),
  staff_time_task_comments: new Set(['author_display_snapshot']),
  staff_time_reports: new Set(['customer_snapshot']),
  staff_time_report_events: new Set(['metadata']),
}

export type StaffDictionaryEntryRef = {
  value: string
  label: string
  icon?: string | null
  color?: string | null
}

export type StaffSeedDictionaries = {
  activityTypes: StaffDictionaryEntryRef[]
  addressTypes: StaffDictionaryEntryRef[]
  supportCategories: StaffDictionaryEntryRef[]
}

export type StaffTeamRef = {
  id: string
  name: string
}

export type StaffTeamRoleRef = {
  id: string
  teamId: string
  name: string
}

export type StaffTimeTagRef = {
  id: string
  slug: string
  label: string
  color: string
}

export type StaffTaskStatusRef = {
  id: string
  slug: string
  name: string
  isDefault: boolean
  isDone: boolean
}

export type StaffProjectRef = {
  id: string
  code: string
  name: string
  status: 'active' | 'on_hold' | 'completed'
  budgetKind: 'none' | 'hours' | 'amount'
  hourlyRate: string
  currencyCode: string
  billableByDefault: boolean
  customerId: string
  customerName: string
  statuses: StaffTaskStatusRef[]
}

export type StaffSeedRefs = {
  owners: string[]
  dictionaries: StaffSeedDictionaries
  teams: StaffTeamRef[]
  roles: StaffTeamRoleRef[]
  tags: StaffTimeTagRef[]
  projects: StaffProjectRef[]
  routingRuleIds: string[]
  routingRuleCategories: Array<string | null>
}

export type StaffSeedIdentity = SeedIdentityBase & {
  profile: StaffPerfProfileId
  teamCount: number
  projectCount: number
  memberCount: number
  taskCount: number
  entryCount: number
  reportCount: number
}

export type StaffSeedProgress = {
  nextMemberIndex: number
  nextTaskIndex: number
  nextEntryIndex: number
  nextReportIndex: number
}

export type StaffSeedState = SeedStateFile<StaffSeedIdentity, StaffSeedProgress, StaffManifestCounts>

export type StaffGeneratorContext = {
  profile: StaffPerfProfile
  tier: PerfTier
  seed: number
  anchor: Date
  scale: number
  scope: SeedScope
  namespace: string
  teamCount: number
  projectCount: number
  memberCount: number
  taskCount: number
  entryCount: number
  reportCount: number
  refs: StaffSeedRefs
}

export type GeneratedMemberBatch = {
  rows: Record<StaffMemberBatchTable, SqlRow[]>
  customFields: CustomFieldDraft[]
}

export type GeneratedTaskBatch = {
  rows: Record<StaffTaskBatchTable, SqlRow[]>
}

export type GeneratedEntryBatch = {
  rows: Record<StaffEntryBatchTable, SqlRow[]>
}

export type GeneratedReportBatch = {
  rows: Record<StaffReportBatchTable, SqlRow[]>
}

export type StaffPerfManifest = PerfManifestBase<StaffManifestCounts>
