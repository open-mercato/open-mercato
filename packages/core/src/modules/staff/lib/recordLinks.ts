export const STAFF_TIME_PROJECT_ENTITY_ID = 'staff:staff_time_project'

export function buildStaffTimeProjectHref(projectId: unknown): string {
  return `/backend/staff/time-tracking/projects/${encodeURIComponent(String(projectId))}`
}

export function buildStaffTimeProjectCitationLabel(record: { name?: unknown }): string | null {
  return record.name === null || record.name === undefined ? null : String(record.name)
}
