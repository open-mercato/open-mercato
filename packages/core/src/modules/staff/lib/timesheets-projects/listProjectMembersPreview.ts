import type { AwilixContainer } from 'awilix'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { localizedStaffNames } from '../time-tracking/localizedNames'
import { isWithinAssignmentWindow, normalizeAssignmentGraceDays, toDayIndex } from '../time-tracking/projectAssignment'
import type { EntityManager } from '@mikro-orm/postgresql'
import { StaffTeamMember, StaffTimeProjectMember } from '../../data/entities'
import { computeInitials } from './initials'

export { computeInitials }

export type MembersPreviewScope = {
  em: EntityManager
  container?: AwilixContainer
  organizationId: string
  tenantId: string
  assignmentGraceDays?: number | null
  now?: Date
  projectIds: string[]
  maxPerProject?: number
}

export type MemberPreview = {
  id: string
  name: string
  initials: string
  avatarUrl: string | null
}

export type ProjectMembersPreview = {
  total: number
  preview: MemberPreview[]
  myRole: string | null
}

const DEFAULT_MAX = 4

export async function listProjectMembersPreview(
  scope: MembersPreviewScope & { callerStaffMemberId?: string | null },
): Promise<Map<string, ProjectMembersPreview>> {
  const maxPerProject = scope.maxPerProject ?? DEFAULT_MAX
  const result = new Map<string, ProjectMembersPreview>()
  for (const id of scope.projectIds) {
    result.set(id, { total: 0, preview: [], myRole: null })
  }
  if (scope.projectIds.length === 0) return result

  const em = scope.em.fork()
  const memberships = await findWithDecryption(em,
    StaffTimeProjectMember,
    {
      timeProjectId: { $in: scope.projectIds },
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      status: 'active',
      deletedAt: null,
    },
    { orderBy: { createdAt: 'asc' } },
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )

  const staffMemberIds = Array.from(new Set(memberships.map((m) => m.staffMemberId)))
  if (staffMemberIds.length === 0) return result

  const teamMembers = await findWithDecryption(em, StaffTeamMember, {
    id: { $in: staffMemberIds },
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    deletedAt: null,
  }, { fields: ['id', 'displayName'] }, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  const names = await localizedStaffNames(scope, 'staff_team_member', teamMembers.map((tm) => [tm.id, tm.displayName]))

  for (const membership of memberships) {
    if (!(isWithinAssignmentWindow(membership, toDayIndex(scope.now ?? new Date())!, normalizeAssignmentGraceDays(scope.assignmentGraceDays))) || !names.has(membership.staffMemberId)) continue
    const bucket = result.get(membership.timeProjectId)
    if (!bucket) continue
    bucket.total += 1
    if (scope.callerStaffMemberId && membership.staffMemberId === scope.callerStaffMemberId) {
      bucket.myRole = membership.role ?? null
    }
    if (bucket.preview.length >= maxPerProject) continue
    const name = names.get(membership.staffMemberId)
    if (!name) continue
    bucket.preview.push({
      id: membership.staffMemberId,
      name,
      initials: computeInitials(name),
      avatarUrl: null,
    })
  }

  return result
}
