import { isProjectAccessibleOnDate, type ProjectAccess } from './access'

export const MANAGE_ALL_ENTRIES_FEATURE = 'staff.timesheets.manage_all'

export type TimeEntryVisibility = {
  all: boolean
  projectIds: readonly string[]
  /** Members whose entries without a project are visible to the caller. */
  projectlessStaffMemberIds: readonly string[]
}

/**
 * Which entries a caller may see through their projects: entries on the projects
 * they belong to, plus their OWN entries that name no project. The list query and
 * the per-record checks both read it, so they cannot disagree about a row.
 */
export function resolveTimeEntryVisibility(access: ProjectAccess): TimeEntryVisibility {
  if (access.canManageAll) return { all: true, projectIds: [], projectlessStaffMemberIds: [] }
  return {
    all: false,
    projectIds: access.projectIds,
    projectlessStaffMemberIds: access.staffMemberIds ?? (access.staffMemberId ? [access.staffMemberId] : []),
  }
}

export function isTimeEntryVisible(
  access: ProjectAccess,
  entry: { projectId: string | null; staffMemberId: string },
): boolean {
  const visibility = resolveTimeEntryVisibility(access)
  if (visibility.all) return true
  return entry.projectId
    ? visibility.projectIds.includes(entry.projectId)
    : visibility.projectlessStaffMemberIds.includes(entry.staffMemberId)
}

export type TimeEntryWriteAccess = {
  access: ProjectAccess
  hasManageAll: boolean
}

export type TimeEntryWriteTarget = {
  projectId: string | null
  entryStaffMemberId: string
  date: Date | string | null | undefined
}

export type TimeEntryWriteDenial = 'notAssigned' | 'outsideAssignmentWindow' | 'notOwner'

/**
 * Every entry write intersects the caller's project access. An entry that names a
 * project is writable by a project manager or by a member assigned to it today
 * (D-12) whose assignment also covers the entry's own date; an entry with no
 * project belongs to nobody else, so only the member who logged it may touch it.
 * `staff.timesheets.manage_all` stays a superset of both, which is what it has
 * always meant on this route.
 */
export function resolveTimeEntryWriteDenial(
  write: TimeEntryWriteAccess,
  target: TimeEntryWriteTarget,
): TimeEntryWriteDenial | null {
  if (write.hasManageAll || write.access.canManageAll) return null
  if (target.projectId) {
    if (!write.access.projectIds.includes(target.projectId)) return 'notAssigned'
    return isProjectAccessibleOnDate(write.access, target.projectId, target.date) ? null : 'outsideAssignmentWindow'
  }
  const ownMemberIds = write.access.staffMemberIds ?? (write.access.staffMemberId ? [write.access.staffMemberId] : [])
  if (target.entryStaffMemberId && ownMemberIds.includes(target.entryStaffMemberId)) return null
  return 'notOwner'
}
