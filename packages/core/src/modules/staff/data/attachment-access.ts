import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  AttachmentAccessInput,
  AttachmentAccessPrefetchInput,
  AttachmentAccessResolver,
  ProtectedAttachmentTarget,
} from '@open-mercato/core/modules/attachments'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { getOwnStaffMemberIds } from '../lib/staffMemberResolver'
import { assertProjectAccess, type ProjectAccess } from '../lib/time-tracking/access'
import { resolveStaffProjectAccess } from '../lib/time-tracking/listProjectAccess'
import {
  isTimeEntryVisible,
  MANAGE_ALL_ENTRIES_FEATURE,
  resolveTimeEntryWriteDenial,
} from '../lib/time-tracking/timeEntryAccess'
import { canAccessReportProjects } from '../lib/timesheets-reports/reportProjectAccess'
import { StaffTimeEntry, StaffTimeProject, StaffTimeReport, StaffTimeReportProject, StaffTimeTask } from './entities'

type OwnerScope = { tenantId: string; organizationId: string }
type StaffAttachmentResolver = AttachmentAccessResolver & { targetEntity: string }
type OwnerVerdict = 'allowed' | 'hidden' | 'readOnly'

type OwnerRule<Owner, Caller> = {
  id: string
  targetEntity: string
  viewFeature: string
  manageFeature: string
  loadCaller(input: AttachmentAccessPrefetchInput, scope: OwnerScope): Promise<Caller>
  loadOwners(em: EntityManager, scope: OwnerScope, ids: string[]): Promise<Map<string, Owner>>
  judge(caller: Caller, owner: Owner, write: boolean): OwnerVerdict
}

const recordIdSchema = z.string().uuid()
const WRITE_ACTIONS: ReadonlySet<AttachmentAccessInput['action']> = new Set(['create', 'reassign', 'delete'])
const allowed = { ok: true } as const
const notFound = { ok: false, status: 404, reason: 'staff_record_not_found' } as const
const manageRequired = { ok: false, status: 403, reason: 'staff_manage_required' } as const

function hasFeature(input: AttachmentAccessPrefetchInput, feature: string): boolean {
  return authorizeFeatures([feature], {
    grantedFeatures: input.subject.userFeatures,
    unrestricted: input.subject.isSuperAdmin,
  })
}

function ownerScope(input: AttachmentAccessPrefetchInput): OwnerScope | null {
  const { tenantId, organizationId } = input.subject
  return tenantId && organizationId ? { tenantId, organizationId } : null
}

function loadProjectAccess(input: AttachmentAccessPrefetchInput, scope: OwnerScope): Promise<ProjectAccess> {
  return resolveStaffProjectAccess(input.container, input.subject.auth.sub, scope.tenantId, scope.organizationId)
}

function projectVerdict(access: ProjectAccess, projectId: string): OwnerVerdict {
  return assertProjectAccess(access, projectId) ? 'allowed' : 'hidden'
}

function ownerResolver<Owner, Caller>(rule: OwnerRule<Owner, Caller>): StaffAttachmentResolver {
  function resolveCaller(
    input: AttachmentAccessPrefetchInput,
    scope: OwnerScope,
    cache: Map<string, unknown>,
  ): Promise<Caller> {
    const key = JSON.stringify(['caller', input.subject.auth.sub, scope.tenantId, scope.organizationId])
    const cached = cache.get(key) as Promise<Caller> | undefined
    if (cached) return cached
    const pending = rule.loadCaller(input, scope)
    cache.set(key, pending)
    return pending
  }

  async function resolveOwners(
    input: AttachmentAccessPrefetchInput,
    scope: OwnerScope,
    ids: readonly string[],
    cache: Map<string, unknown>,
  ): Promise<(Owner | null)[]> {
    const keyFor = (id: string) => JSON.stringify(['owner', scope.tenantId, scope.organizationId, id])
    const missing = ids.filter((id) => !cache.has(keyFor(id)))
    if (missing.length > 0) {
      const em = input.em ?? input.container.resolve<EntityManager>('em')
      const owners = await rule.loadOwners(em, scope, missing)
      for (const id of missing) cache.set(keyFor(id), owners.get(id) ?? null)
    }
    return ids.map((id) => cache.get(keyFor(id)) as Owner | null)
  }

  function ownerIds(input: AttachmentAccessPrefetchInput): string[] {
    return [...new Set(
      input.targets
        .filter((target) => target.entityId === rule.targetEntity)
        .map((target) => target.recordId.toLowerCase()),
    )]
  }

  return {
    id: rule.id,
    targetEntity: rule.targetEntity,
    targetPartition: '*',
    async resolve(input) {
      const write = WRITE_ACTIONS.has(input.action)
      const scope = ownerScope(input)
      const ids = ownerIds(input)
      if (!scope || ids.length === 0 || ids.some((id) => !recordIdSchema.safeParse(id).success)) return notFound
      if (!hasFeature(input, write ? rule.manageFeature : rule.viewFeature)) return write ? manageRequired : notFound
      if (input.signal.aborted) return notFound

      // The last check before a write must see the current rows, not the ones of the earlier check.
      const cache = input.commitBoundary ? new Map<string, unknown>() : input.cache
      const caller = await resolveCaller(input, scope, cache)
      const owners = await resolveOwners(input, scope, ids, cache)
      if (input.signal.aborted) return notFound

      const verdicts = owners.map((owner) => (owner === null ? 'hidden' : rule.judge(caller, owner, write)))
      if (input.action === 'read' || input.action === 'render') {
        return verdicts.includes('allowed') ? allowed : notFound
      }
      if (verdicts.includes('hidden')) return notFound
      return verdicts.includes('readOnly') ? manageRequired : allowed
    },
    async prefetch(input) {
      const scope = ownerScope(input)
      const ids = ownerIds(input).filter((id) => recordIdSchema.safeParse(id).success)
      if (!scope || ids.length === 0) return
      if (!hasFeature(input, WRITE_ACTIONS.has(input.action) ? rule.manageFeature : rule.viewFeature)) return
      await resolveOwners(input, scope, ids, input.cache)
    },
  }
}

export const attachmentAccessResolvers: StaffAttachmentResolver[] = [
  ownerResolver<string, ProjectAccess>({
    id: 'staff.time-task-attachments',
    targetEntity: 'staff:staff_time_task',
    viewFeature: 'staff.timesheets.tasks.view',
    manageFeature: 'staff.timesheets.tasks.manage',
    loadCaller: loadProjectAccess,
    async loadOwners(em, scope, ids) {
      const tasks = await findWithDecryption(
        em, StaffTimeTask, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id', 'timeProjectId'] }, scope,
      )
      return new Map(tasks.map((task) => [task.id, task.timeProjectId]))
    },
    judge: projectVerdict,
  }),
  ownerResolver<string, ProjectAccess>({
    id: 'staff.time-project-attachments',
    targetEntity: 'staff:staff_time_project',
    viewFeature: 'staff.timesheets.projects.view',
    manageFeature: 'staff.timesheets.projects.manage',
    loadCaller: loadProjectAccess,
    async loadOwners(em, scope, ids) {
      const projects = await findWithDecryption(
        em, StaffTimeProject, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id'] }, scope,
      )
      return new Map(projects.map((project) => [project.id, project.id]))
    },
    judge: projectVerdict,
  }),
  ownerResolver<
    { projectId: string | null; staffMemberId: string; date: Date | string },
    { access: ProjectAccess; hasManageAll: boolean; ownStaffMemberIds: string[] }
  >({
    id: 'staff.time-entry-attachments',
    targetEntity: 'staff:staff_time_entry',
    viewFeature: 'staff.timesheets.view',
    manageFeature: 'staff.timesheets.manage_own',
    async loadCaller(input, scope) {
      const em = input.container.resolve<EntityManager>('em').fork()
      const [access, ownStaffMemberIds] = await Promise.all([
        loadProjectAccess(input, scope),
        getOwnStaffMemberIds(em, input.subject.auth.sub, scope.tenantId, scope.organizationId),
      ])
      return { access, ownStaffMemberIds, hasManageAll: hasFeature(input, MANAGE_ALL_ENTRIES_FEATURE) }
    },
    async loadOwners(em, scope, ids) {
      const entries = await findWithDecryption(
        em,
        StaffTimeEntry,
        { ...scope, id: { $in: ids }, deletedAt: null },
        { fields: ['id', 'timeProjectId', 'staffMemberId', 'date'] },
        scope,
      )
      return new Map(entries.map((entry) => [
        entry.id,
        { projectId: entry.timeProjectId ?? null, staffMemberId: entry.staffMemberId, date: entry.date },
      ]))
    },
    judge({ access, hasManageAll, ownStaffMemberIds }, entry, write) {
      const isListed = (hasManageAll || ownStaffMemberIds.includes(entry.staffMemberId)) && isTimeEntryVisible(access, entry)
      if (!isListed) return 'hidden'
      if (!write) return 'allowed'
      const denial = resolveTimeEntryWriteDenial(
        { access, hasManageAll },
        { projectId: entry.projectId, entryStaffMemberId: entry.staffMemberId, date: entry.date },
      )
      return denial ? 'readOnly' : 'allowed'
    },
  }),
  ownerResolver<string[], ProjectAccess>({
    id: 'staff.time-report-attachments',
    targetEntity: 'staff:staff_time_report',
    viewFeature: 'staff.timesheets.reports.view',
    manageFeature: 'staff.timesheets.reports.manage',
    loadCaller: loadProjectAccess,
    async loadOwners(em, scope, ids) {
      const reports = await findWithDecryption(
        em, StaffTimeReport, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id'] }, scope,
      )
      const projectIdsByReport = new Map(reports.map((report) => [report.id, [] as string[]]))
      if (reports.length === 0) return projectIdsByReport
      const links = await findWithDecryption(
        em,
        StaffTimeReportProject,
        { ...scope, reportId: { $in: [...projectIdsByReport.keys()] } },
        { fields: ['reportId', 'timeProjectId'] },
        scope,
      )
      for (const link of links) projectIdsByReport.get(link.reportId)?.push(link.timeProjectId)
      return projectIdsByReport
    },
    judge: (access, projectIds) => (canAccessReportProjects(access, projectIds) ? 'allowed' : 'hidden'),
  }),
]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = attachmentAccessResolvers.map((resolver) => ({
  resolverId: resolver.id,
  targetPartition: '*',
  targetEntity: resolver.targetEntity,
}))
