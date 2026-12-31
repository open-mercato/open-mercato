import type { PerfTier } from '@open-mercato/shared/lib/perfSeed'
import { PROJECT_COLOR_KEYS, type ProjectColorKey } from '@open-mercato/core/modules/staff/lib/timesheets-ui/colors'
import { BUILT_IN_TIME_ENTRY_SOURCE_IDS, type BuiltInTimeEntrySource } from '@open-mercato/core/modules/staff/lib/time-tracking/timeEntrySources'
import { BUILT_IN_REPORT_GROUPING_IDS, type BuiltInReportGrouping } from '@open-mercato/core/modules/staff/lib/timesheets-reports/reportGroupings'
import type {
  StaffLeaveRequestStatus,
  StaffSupportPortalStatus,
  StaffTimeProjectBudgetKind,
  StaffTimeProjectStatus,
  StaffTimeReportNonBillableMode,
  StaffTimeReportPeriodKind,
  StaffTimeReportStatus,
} from '@open-mercato/core/modules/staff/data/entities'

export const STAFF_PERF_SUITE = 'staff' as const
export const STAFF_PERF_PROFILES = ['perf-v1'] as const
export type StaffPerfProfileId = (typeof STAFF_PERF_PROFILES)[number]

export type StaffTierCounts = {
  teams: number
  rolesPerTeam: number
  projects: number
  members: number
  tasks: number
  entries: number
  reports: number
}

export type StaffPerfProfile = {
  id: StaffPerfProfileId
  tiers: Record<PerfTier, StaffTierCounts>
  tagCount: number
  catalogCap: number
  hotSetMembers: number
  hotSetProjects: number
  uniqueSurnameRate: number
  roundingUnitMinutes: 15
  roundingDirection: 'up'
  currencies: readonly ('USD' | 'EUR' | 'GBP' | 'PLN')[]
  maxEntriesPerReport: number
}

export const STAFF_PERF_PROFILE_V1: StaffPerfProfile = {
  id: 'perf-v1',
  tiers: {
    XS: { teams: 6, rolesPerTeam: 3, projects: 12, members: 100, tasks: 120, entries: 300, reports: 8 },
    S: { teams: 16, rolesPerTeam: 3, projects: 40, members: 1_000, tasks: 1_200, entries: 3_000, reports: 30 },
    M: { teams: 40, rolesPerTeam: 3, projects: 120, members: 5_000, tasks: 6_000, entries: 15_000, reports: 100 },
    L: { teams: 80, rolesPerTeam: 3, projects: 300, members: 20_000, tasks: 24_000, entries: 60_000, reports: 300 },
  },
  tagCount: 16,
  catalogCap: 200,
  hotSetMembers: 25,
  hotSetProjects: 10,
  uniqueSurnameRate: 0.05,
  roundingUnitMinutes: 15,
  roundingDirection: 'up',
  currencies: ['USD', 'EUR', 'GBP', 'PLN'],
  maxEntriesPerReport: 24,
}

export const STAFF_PERF_PROFILE_BY_ID: Record<StaffPerfProfileId, StaffPerfProfile> = {
  'perf-v1': STAFF_PERF_PROFILE_V1,
}

export function resolveScaledCounts(
  profile: StaffPerfProfile,
  tier: PerfTier,
  scale: number,
): {
  teamCount: number
  projectCount: number
  memberCount: number
  taskCount: number
  entryCount: number
  reportCount: number
} {
  const base = profile.tiers[tier]
  return {
    teamCount: Math.max(3, Math.round(base.teams * scale)),
    projectCount: Math.max(4, Math.round(base.projects * scale)),
    memberCount: Math.max(6, Math.round(base.members * scale)),
    taskCount: Math.max(16, Math.round(base.tasks * scale)),
    entryCount: Math.max(16, Math.round(base.entries * scale)),
    reportCount: Math.max(4, Math.round(base.reports * scale)),
  }
}

export const UNIQUE_SURNAME_PREFIX = 'Perfstaff'

export const NO_MATCH_TERMS = [
  'xzqv_no_staff_match_01',
  'qqzz_missing_employee_02',
  'zzkk_unknown_project_03',
  'vvjj_nonexistent_task_04',
  'wwyy_empty_timesheet_05',
] as const

export const FIRST_NAMES = [
  'Alex', 'Priya', 'Marta', 'Samir', 'Jordan', 'Elena', 'Tomasz', 'Hannah',
  'Kenji', 'Sofia', 'Lukas', 'Nadia', 'Mateo', 'Clara', 'Devon', 'Amina',
  'Henrik', 'Mei', 'Rafael', 'Katarzyna', 'Owen', 'Yuki', 'Daniela', 'Noah',
  'Zofia', 'Liam', 'Fatima', 'Gabriel', 'Sienna', 'Viktor', 'Ananya', 'Caleb',
] as const

export const LAST_NAME_HEADS = [
  'Kowal', 'Nordv', 'Bergm', 'Hadda', 'Solis', 'Varga', 'Lindq', 'Moran',
  'Takah', 'Okafo', 'Mercer', 'Richt', 'Kelle', 'Navar', 'Bauer', 'Soren',
] as const

export const LAST_NAME_TAILS = [
  'ski', 'ik', 'ann', 'ad', 'ez', 'as', 'vist', 'o',
  'ashi', 'or', 'ton', 'er', 'ry', 'ro', 'man', 'sen',
] as const

export const TEAM_NAMES = [
  'Platform Engineering',
  'Product Design',
  'Cloud Operations',
  'Customer Advisory',
  'Data Analytics',
  'Security & Compliance',
  'Frontend Experience',
  'Enterprise Delivery',
  'Mobile Foundations',
  'Integration Architecture',
  'Quality Engineering',
  'Revenue Systems',
] as const

export const ROLE_TEMPLATES = [
  { name: 'Senior Engineer', icon: 'lucide:server', color: '#2563eb' },
  { name: 'Product Designer', icon: 'lucide:pen-tool', color: '#f97316' },
  { name: 'Delivery Lead', icon: 'lucide:layout-grid', color: '#14b8a6' },
  { name: 'Site Reliability Engineer', icon: 'lucide:cloud', color: '#7c3aed' },
  { name: 'Solutions Architect', icon: 'lucide:compass', color: '#0ea5e9' },
  { name: 'QA Specialist', icon: 'lucide:shield-check', color: '#16a34a' },
] as const

export const MEMBER_TAG_POOL = [
  'backend', 'frontend', 'platform', 'design-system', 'devops',
  'architecture', 'mobile', 'data', 'security', 'consulting',
  'mentoring', 'on-call', 'analytics', 'support',
] as const

export const PROJECT_NAME_PREFIXES = [
  'Apollo', 'Atlas', 'Orbit', 'Nova', 'Helios', 'Vanguard',
  'Meridian', 'Summit', 'Horizon', 'Beacon', 'Catalyst', 'Pinnacle',
] as const

export const PROJECT_NAME_SUFFIXES = [
  'Portal Modernization',
  'Data Warehouse Rollout',
  'ERP Migration',
  'Support Retainer',
  'Checkout Optimization',
  'Identity Consolidation',
  'Analytics Suite',
  'Mobile Companion',
] as const

export const PROJECT_TYPES = ['Fixed scope', 'Time & materials', 'Retainer', 'Discovery', 'Internal'] as const
export const PROJECT_STATUSES: readonly StaffTimeProjectStatus[] = ['active', 'on_hold', 'completed'] as const
export const PROJECT_BUDGET_KINDS: readonly StaffTimeProjectBudgetKind[] = ['none', 'hours', 'amount'] as const
export const PROJECT_HOURLY_RATES = ['95', '120', '135.5', '150', '165', '185.75', '210'] as const
export const PROJECT_COLOR_POOL: readonly ProjectColorKey[] = PROJECT_COLOR_KEYS

export const CUSTOMER_ACCOUNT_NAMES = [
  'Brightside Solar LLC',
  'Harborview Analytics Inc.',
  'Copperleaf Design Co.',
  'Nordvik Logistics AS',
  'Meridian Health Systems',
  'Crestline Retail Group',
  'Solstice Energy Partners',
  'Redwood Manufacturing Corp.',
] as const

export const TIME_TAG_SEEDS = [
  { slug: 'client-call', label: 'Client call', color: 'blue' },
  { slug: 'development', label: 'Development', color: 'indigo' },
  { slug: 'bugfix', label: 'Bugfix', color: 'red' },
  { slug: 'research', label: 'Research', color: 'purple' },
  { slug: 'internal', label: 'Internal', color: 'slate' },
  { slug: 'architecture', label: 'Architecture', color: 'teal' },
  { slug: 'code-review', label: 'Code review', color: 'cyan' },
  { slug: 'deployment', label: 'Deployment', color: 'emerald' },
  { slug: 'documentation', label: 'Documentation', color: 'yellow' },
  { slug: 'support-triage', label: 'Support triage', color: 'orange' },
  { slug: 'design-qa', label: 'Design QA', color: 'pink' },
  { slug: 'performance', label: 'Performance', color: 'green' },
  { slug: 'security-audit', label: 'Security audit', color: 'red' },
  { slug: 'workshop', label: 'Workshop', color: 'blue' },
  { slug: 'migration', label: 'Migration', color: 'purple' },
  { slug: 'onboarding', label: 'Onboarding', color: 'teal' },
] as const

export const LEAVE_REQUEST_STATUSES: readonly StaffLeaveRequestStatus[] = ['pending', 'approved', 'rejected'] as const
export const LEAVE_REASONS = [
  'Annual vacation',
  'Medical appointment',
  'Family care leave',
  'Conference attendance',
  'Personal day',
] as const

export const TIMEZONES = [
  'UTC',
  'Europe/Warsaw',
  'Europe/London',
  'America/New_York',
  'America/Los_Angeles',
  'Asia/Tokyo',
] as const

export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contract', 'intern'] as const
export const WORK_MODES = ['onsite', 'hybrid', 'remote'] as const
export const ACTIVITY_OUTCOMES = ['completed', 'rescheduled', 'blocked'] as const

export const TIME_ENTRY_SOURCES: readonly BuiltInTimeEntrySource[] = BUILT_IN_TIME_ENTRY_SOURCE_IDS
export const TIME_ENTRY_DURATIONS = [30, 45, 50, 60, 75, 90, 110, 120, 150, 180, 210, 240] as const

export const REPORT_GROUPINGS: readonly BuiltInReportGrouping[] = BUILT_IN_REPORT_GROUPING_IDS
export const REPORT_PERIOD_KINDS: readonly StaffTimeReportPeriodKind[] = ['week', 'month', 'year', 'custom'] as const
export const REPORT_NONBILLABLE_MODES: readonly StaffTimeReportNonBillableMode[] = ['separate', 'exclude'] as const
export const REPORT_STATUSES: readonly StaffTimeReportStatus[] = ['closed', 'draft'] as const
export const SUPPORT_PORTAL_STATUS_BY_TASK_SLUG: Record<string, StaffSupportPortalStatus> = {
  backlog: 'received',
  'in-progress': 'in_progress',
  'in-review': 'in_progress',
  done: 'resolved',
}

export const CITIES = [
  { city: 'Warsaw', region: 'Mazowieckie', postalCode: '00-001', country: 'Poland', lat: 52.2297, lon: 21.0122 },
  { city: 'Berlin', region: 'Berlin', postalCode: '10115', country: 'Germany', lat: 52.52, lon: 13.405 },
  { city: 'Austin', region: 'TX', postalCode: '78701', country: 'United States', lat: 30.2672, lon: -97.7431 },
  { city: 'San Francisco', region: 'CA', postalCode: '94105', country: 'United States', lat: 37.7749, lon: -122.4194 },
  { city: 'London', region: 'Greater London', postalCode: 'EC1A 1BB', country: 'United Kingdom', lat: 51.5074, lon: -0.1278 },
  { city: 'Madrid', region: 'Community of Madrid', postalCode: '28014', country: 'Spain', lat: 40.4168, lon: -3.7038 },
] as const

export const PREVIOUS_EMPLOYERS = [
  'Northstar Systems',
  'Cloudbridge Labs',
  'Veloce Digital',
  'Kestrel Software',
  'Helios Consulting',
  'Bluefin Interactive',
] as const

export const DEFAULT_ACTIVITY_TYPES = [
  { value: 'Onboarding', label: 'Onboarding', icon: 'lucide:user-plus', color: '#2563eb' },
  { value: 'Training', label: 'Training', icon: 'lucide:graduation-cap', color: '#0ea5e9' },
  { value: 'Performance review', label: 'Performance review', icon: 'lucide:clipboard-list', color: '#8b5cf6' },
  { value: 'Certification', label: 'Certification', icon: 'lucide:badge-check', color: '#16a34a' },
  { value: 'Time off', label: 'Time off', icon: 'lucide:calendar-minus', color: '#f59e0b' },
  { value: 'Shift change', label: 'Shift change', icon: 'lucide:clock-3', color: '#22c55e' },
  { value: 'Role change', label: 'Role change', icon: 'lucide:shuffle', color: '#f97316' },
] as const

export const DEFAULT_ADDRESS_TYPES = [
  { value: 'home address', label: 'Home address' },
  { value: 'mailing address', label: 'Mailing address' },
  { value: 'job address', label: 'Job address' },
] as const

export const DEFAULT_SUPPORT_CATEGORIES = [
  { value: 'general-question', label: 'General question', icon: 'lucide:message-circle-question', color: '#6366f1' },
  { value: 'technical-issue', label: 'Technical issue', icon: 'lucide:bug', color: '#ef4444' },
  { value: 'change-request', label: 'Change request', icon: 'lucide:git-pull-request', color: '#0d9488' },
  { value: 'billing', label: 'Billing', icon: 'lucide:receipt', color: '#f59e0b' },
] as const
