import type { AwilixContainer } from 'awilix'
import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import type { Attachment, AttachmentPartition } from '@open-mercato/core/modules/attachments/data/entities'
import { scanAuthorizedAttachments } from '@open-mercato/core/modules/attachments/lib/access-query'
import { registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../attachment-access'
import {
  StaffTeamMember,
  StaffTimeEntry,
  StaffTimeProject,
  StaffTimeProjectMember,
  StaffTimeReport,
  StaffTimeReportProject,
  StaffTimeTask,
} from '../entities'

type Row = Record<string, unknown>

const mockTables = new Map<unknown, Row[]>()
const mockQueries: unknown[] = []

function mockMatches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([field, condition]) => {
    const value = row[field] ?? null
    if (condition !== null && typeof condition === 'object') {
      const { $in, $ne } = condition as { $in?: unknown[]; $ne?: unknown }
      if ($in) return $in.includes(value)
      return value !== $ne
    }
    return value === (condition ?? null)
  })
}

function mockFind(entity: unknown, where: Row): Row[] {
  mockQueries.push(entity)
  return (mockTables.get(entity) ?? []).filter((row) => mockMatches(row, where))
}

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Row) => mockFind(entity, where)),
  findOneWithDecryption: jest.fn(async (_em: unknown, entity: unknown, where: Row) => mockFind(entity, where)[0] ?? null),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ t: (key: string) => key, translate: (key: string) => key }),
}))

const uuid = (suffix: number) => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`

const tenantId = uuid(1)
const organizationId = uuid(2)
const otherOrganizationId = uuid(3)
const scope = { tenantId, organizationId }

const memberUser = uuid(10)
const outsiderUser = uuid(11)
const managerUser = uuid(12)
const nonStaffUser = uuid(13)
const supervisorUser = uuid(14)
const viewerUser = uuid(15)
const managerKey = `api_key:${uuid(16)}`
const plainKey = `api_key:${uuid(17)}`

const memberStaff = uuid(20)
const outsiderStaff = uuid(21)
const supervisorStaff = uuid(22)
const viewerStaff = uuid(23)

const sharedProject = uuid(30)
const secondProject = uuid(31)
const outsiderProject = uuid(32)
const deletedProject = uuid(33)
const foreignProject = uuid(34)

const sharedTask = uuid(40)
const outsiderTask = uuid(41)
const deletedTask = uuid(42)
const foreignTask = uuid(43)

const sharedReport = uuid(50)
const mixedReport = uuid(51)
const emptyReport = uuid(52)
const deletedReport = uuid(53)
const foreignReport = uuid(54)

const ownEntry = uuid(60)
const colleagueEntry = uuid(61)
const ownPersonalEntry = uuid(62)
const colleaguePersonalEntry = uuid(63)
const earlyEntry = uuid(64)
const deletedEntry = uuid(65)
const foreignEntry = uuid(66)

const unknownId = uuid(999)

const employeeFeatures = [
  'attachments.view',
  'staff.timesheets.view',
  'staff.timesheets.manage_own',
  'staff.timesheets.tasks.view',
  'staff.timesheets.tasks.manage',
  'staff.timesheets.projects.view',
  'staff.timesheets.reports.view',
  'staff.timesheets.reports.manage',
]
const viewOnlyFeatures = employeeFeatures.filter((feature) => !/manage/.test(feature))

const grants: Record<string, string[]> = {
  [memberUser]: employeeFeatures,
  [outsiderUser]: employeeFeatures,
  [managerUser]: ['attachments.*', 'staff.*'],
  [nonStaffUser]: employeeFeatures,
  [supervisorUser]: [...employeeFeatures, 'staff.timesheets.manage_all'],
  [viewerUser]: viewOnlyFeatures,
  [managerKey]: ['staff.*'],
  [plainKey]: employeeFeatures,
}

let rbacUnavailable = false
const rbacService = {
  loadAcl: async () => ({ isSuperAdmin: false, organizations: null }),
  getEffectiveFeatures: async (sub: string) => grants[sub] ?? [],
  getGrantedFeatures: async (sub: string) => grants[sub] ?? [],
  userHasAllFeatures: async (sub: string, required: string[]) => {
    if (rbacUnavailable) throw new Error('unavailable')
    return hasAllFeatures(grants[sub], required)
  },
}
const em: { fork: () => unknown } = { fork: () => em }
const container = {
  resolve: (name: string) => {
    if (name === 'rbacService') return rbacService
    if (name === 'em') return em
    throw new Error(`not registered: ${name}`)
  },
} as unknown as AwilixContainer

const resolverFor = (entityId: string) => {
  const resolver = attachmentAccessResolvers.find((candidate) => candidate.targetEntity === entityId)
  if (!resolver) throw new Error(`no resolver for ${entityId}`)
  return resolver
}

function makeInput(
  sub: string,
  entityId: string,
  recordId: string,
  action: AttachmentAccessInput['action'],
  overrides: Partial<AttachmentAccessInput> = {},
): AttachmentAccessInput {
  return {
    action,
    subject: {
      auth: { sub, tenantId, orgId: organizationId },
      tenantId,
      organizationId,
      userFeatures: grants[sub] ?? [],
      isSuperAdmin: false,
    },
    attachment: {
      id: uuid(900), entityId, recordId, partitionCode: 'privateAttachments', tenantId, organizationId,
      fileName: 'file.txt', mimeType: 'text/plain',
    },
    partition: { code: 'privateAttachments', isPublic: false },
    targets: [{ entityId, recordId, origin: 'primary' }],
    container,
    cache: new Map(),
    signal: new AbortController().signal,
    ...overrides,
  }
}

const decide = (...args: Parameters<typeof makeInput>) => resolverFor(args[1]).resolve(makeInput(...args))

const readActions = ['read', 'render', 'metadata', 'export'] as const
const writeActions = ['create', 'reassign', 'delete'] as const
const allActions = [...readActions, ...writeActions]
const notFound = { ok: false, status: 404, reason: 'staff_record_not_found' }
const manageRequired = { ok: false, status: 403, reason: 'staff_manage_required' }

const ownerCases = [
  { entityId: 'staff:staff_time_task', visible: sharedTask, deleted: deletedTask, foreign: foreignTask },
  { entityId: 'staff:staff_time_project', visible: sharedProject, deleted: deletedProject, foreign: foreignProject },
  { entityId: 'staff:staff_time_report', visible: sharedReport, deleted: deletedReport, foreign: foreignReport },
  { entityId: 'staff:staff_time_entry', visible: ownEntry, deleted: deletedEntry, foreign: foreignEntry },
]

beforeEach(() => {
  rbacUnavailable = false
  mockQueries.length = 0
  mockTables.clear()
  const foreign = { tenantId, organizationId: otherOrganizationId }
  const removed = { deletedAt: new Date() }
  const member = (id: string, userId: string) => ({ id, userId, ...scope })
  mockTables.set(StaffTeamMember, [
    member(memberStaff, memberUser), member(outsiderStaff, outsiderUser),
    member(supervisorStaff, supervisorUser), member(viewerStaff, viewerUser),
  ])
  const membership = (staffMemberId: string, timeProjectId: string) => ({
    staffMemberId, timeProjectId, status: 'active', assignedStartDate: '2026-06-01', assignedEndDate: null, ...scope,
  })
  mockTables.set(StaffTimeProjectMember, [
    ...[memberStaff, supervisorStaff, viewerStaff].flatMap((staffMemberId) => [
      membership(staffMemberId, sharedProject), membership(staffMemberId, deletedProject),
    ]),
    membership(outsiderStaff, outsiderProject),
  ])
  mockTables.set(StaffTimeProject, [
    { id: sharedProject, ...scope }, { id: secondProject, ...scope }, { id: outsiderProject, ...scope },
    { id: deletedProject, ...scope, ...removed }, { id: foreignProject, ...foreign },
  ])
  mockTables.set(StaffTimeTask, [
    { id: sharedTask, timeProjectId: sharedProject, ...scope },
    { id: outsiderTask, timeProjectId: outsiderProject, ...scope },
    { id: deletedTask, timeProjectId: sharedProject, ...scope, ...removed },
    { id: foreignTask, timeProjectId: foreignProject, ...foreign },
  ])
  mockTables.set(StaffTimeReport, [
    { id: sharedReport, ...scope }, { id: mixedReport, ...scope }, { id: emptyReport, ...scope },
    { id: deletedReport, ...scope, ...removed }, { id: foreignReport, ...foreign },
  ])
  const link = (reportId: string, timeProjectId: string) => ({ reportId, timeProjectId, ...scope })
  mockTables.set(StaffTimeReportProject, [
    link(sharedReport, sharedProject), link(mixedReport, sharedProject), link(mixedReport, secondProject),
    link(deletedReport, sharedProject),
  ])
  const entry = (id: string, staffMemberId: string, timeProjectId: string | null, date = '2026-07-01') => ({
    id, staffMemberId, timeProjectId, date, ...scope,
  })
  mockTables.set(StaffTimeEntry, [
    entry(ownEntry, memberStaff, sharedProject),
    entry(colleagueEntry, viewerStaff, sharedProject),
    entry(ownPersonalEntry, memberStaff, null),
    entry(colleaguePersonalEntry, viewerStaff, null),
    entry(earlyEntry, memberStaff, sharedProject, '2026-01-15'),
    { ...entry(deletedEntry, memberStaff, sharedProject), ...removed },
    { ...entry(foreignEntry, memberStaff, sharedProject), ...foreign },
  ])
})
afterEach(() => registerAttachmentAccessResolvers([]))

describe.each(ownerCases)('attachments of $entityId', ({ entityId, visible, deleted, foreign }) => {
  it.each(readActions)('lets a project member %s', async (action) => {
    await expect(decide(memberUser, entityId, visible, action)).resolves.toEqual({ ok: true })
  })

  it.each(allActions)('refuses %s to a user outside the project', async (action) => {
    await expect(decide(outsiderUser, entityId, visible, action)).resolves.toMatchObject({ ok: false })
  })

  it.each(allActions)('keeps %s for a manager of all projects', async (action) => {
    await expect(decide(managerUser, entityId, visible, action)).resolves.toEqual({ ok: true })
  })

  it.each(writeActions)('requires the manage feature to %s', async (action) => {
    await expect(decide(viewerUser, entityId, visible, action)).resolves.toEqual(manageRequired)
  })

  it('requires the view feature to read', async () => {
    const input = makeInput(memberUser, entityId, visible, 'read')
    await expect(resolverFor(entityId).resolve({ ...input, subject: { ...input.subject, userFeatures: ['attachments.view'] } }))
      .resolves.toEqual(notFound)
  })

  it('refuses a user without a staff record', async () => {
    await expect(decide(nonStaffUser, entityId, visible, 'read')).resolves.toEqual(notFound)
  })

  it.each([
    ['deleted', deleted], ['foreign-organization', foreign], ['unknown', unknownId], ['malformed', 'draft-1'], ['empty', ''],
  ])('refuses a %s parent, for managers too', async (_label, recordId) => {
    for (const action of allActions) {
      await expect(decide(managerUser, entityId, recordId, action)).resolves.toEqual(notFound)
    }
  })

  it.each([{ tenantId: null }, { organizationId: null }])('refuses when the scope misses %j', async (missing) => {
    const input = makeInput(managerUser, entityId, visible, 'read')
    await expect(resolverFor(entityId).resolve({ ...input, subject: { ...input.subject, ...missing } })).resolves.toEqual(notFound)
    expect(mockQueries).toEqual([])
  })

  it('refuses when access cannot be established', async () => {
    rbacUnavailable = true
    await expect(decide(managerUser, entityId, visible, 'read')).resolves.toEqual(notFound)
  })

  it('looks at the current row again at the commit boundary', async () => {
    const input = makeInput(managerUser, entityId, visible, 'create')
    await expect(resolverFor(entityId).resolve(input)).resolves.toEqual({ ok: true })
    for (const rows of mockTables.values()) for (const row of rows) if (row.id === visible) row.deletedAt = new Date()
    await expect(resolverFor(entityId).resolve({ ...input, commitBoundary: true })).resolves.toEqual(notFound)
  })
})

describe('project scoped owners', () => {
  it.each(['staff:staff_time_task', 'staff:staff_time_report'])('lets a member write on %s', async (entityId) => {
    const recordId = entityId === 'staff:staff_time_task' ? sharedTask : sharedReport
    for (const action of writeActions) {
      await expect(decide(memberUser, entityId, recordId, action)).resolves.toEqual({ ok: true })
    }
  })

  it('needs access to every project of a report', async () => {
    await expect(decide(memberUser, 'staff:staff_time_report', mixedReport, 'read')).resolves.toEqual(notFound)
    await expect(decide(memberUser, 'staff:staff_time_report', emptyReport, 'read')).resolves.toEqual(notFound)
    await expect(decide(managerUser, 'staff:staff_time_report', mixedReport, 'read')).resolves.toEqual({ ok: true })
    await expect(decide(managerUser, 'staff:staff_time_report', emptyReport, 'read')).resolves.toEqual({ ok: true })
  })

  it('follows the same rule for API keys', async () => {
    await expect(decide(managerKey, 'staff:staff_time_task', outsiderTask, 'read')).resolves.toEqual({ ok: true })
    await expect(decide(plainKey, 'staff:staff_time_task', outsiderTask, 'read')).resolves.toEqual(notFound)
  })

  it('serves a file linked to several tasks through any visible one and changes it only through all', async () => {
    const entityId = 'staff:staff_time_task'
    const targets = [
      { entityId, recordId: sharedTask, origin: 'primary' as const },
      { entityId, recordId: outsiderTask, origin: 'assignment' as const },
    ]
    const withTargets = (sub: string, action: AttachmentAccessInput['action']) =>
      decide(sub, entityId, sharedTask, action, { targets })
    await expect(withTargets(memberUser, 'read')).resolves.toEqual({ ok: true })
    await expect(withTargets(memberUser, 'metadata')).resolves.toEqual(notFound)
    await expect(withTargets(memberUser, 'delete')).resolves.toEqual(notFound)
    await expect(withTargets(memberUser, 'reassign')).resolves.toEqual(notFound)
    await expect(withTargets(managerUser, 'delete')).resolves.toEqual({ ok: true })
  })
})

describe('time entries', () => {
  const entityId = 'staff:staff_time_entry'

  it('shows a member their own entries only', async () => {
    await expect(decide(memberUser, entityId, ownPersonalEntry, 'read')).resolves.toEqual({ ok: true })
    await expect(decide(memberUser, entityId, colleagueEntry, 'read')).resolves.toEqual(notFound)
    await expect(decide(memberUser, entityId, colleaguePersonalEntry, 'read')).resolves.toEqual(notFound)
  })

  it('shows colleagues on shared projects to a caller who manages all entries', async () => {
    await expect(decide(supervisorUser, entityId, colleagueEntry, 'read')).resolves.toEqual({ ok: true })
    await expect(decide(supervisorUser, entityId, colleagueEntry, 'delete')).resolves.toEqual({ ok: true })
    await expect(decide(supervisorUser, entityId, colleaguePersonalEntry, 'read')).resolves.toEqual(notFound)
  })

  it('lets a member change only entries dated inside their assignment', async () => {
    await expect(decide(memberUser, entityId, ownEntry, 'delete')).resolves.toEqual({ ok: true })
    await expect(decide(memberUser, entityId, earlyEntry, 'read')).resolves.toEqual({ ok: true })
    await expect(decide(memberUser, entityId, earlyEntry, 'delete')).resolves.toEqual(manageRequired)
  })
})

describe('with the attachment access registry', () => {
  const partition = { code: 'privateAttachments', isPublic: false, ...scope } as AttachmentPartition
  const authFor = (sub: string) => ({ sub, tenantId, orgId: organizationId })
  const register = () => registerAttachmentAccessResolvers([
    { moduleId: 'staff', resolvers: attachmentAccessResolvers, protectedTargets: protectedAttachmentTargets },
  ])
  const attachments = Array.from({ length: 230 }, (_, index) => ({
    id: uuid(1000 + index),
    entityId: 'staff:staff_time_task',
    recordId: index % 2 ? outsiderTask : sharedTask,
    partitionCode: partition.code,
    fileName: `${index}.txt`,
    mimeType: 'text/plain',
    storageMetadata: null,
    ...scope,
  })) as unknown as Attachment[]
  const scan = (sub: string) => scanAuthorizedAttachments({
    auth: authFor(sub),
    context: createAttachmentAccessContext(container),
    partitions: [partition],
    loadBatch: async (offset, limit) => attachments.slice(offset, offset + limit),
  })

  beforeEach(register)

  it('lists only the files of visible tasks and still lists all of them for a manager', async () => {
    const forMember = await scan(memberUser)
    expect(forMember.total).toBe(115)
    expect(new Set(forMember.records.map((record) => record.recordId))).toEqual(new Set([sharedTask]))
    expect((await scan(nonStaffUser)).total).toBe(0)
    expect((await scan(managerUser)).total).toBe(230)
  })

  it('reads the owners of a library page together', async () => {
    const manyTasks = Array.from({ length: 100 }, (_, index) => ({ id: uuid(5000 + index), timeProjectId: sharedProject, ...scope }))
    mockTables.get(StaffTimeTask)?.push(...manyTasks)
    const page = manyTasks.map((task, index) => ({ ...attachments[index], recordId: task.id })) as Attachment[]
    const result = await scanAuthorizedAttachments({
      auth: authFor(memberUser),
      context: createAttachmentAccessContext(container),
      partitions: [partition],
      loadBatch: async (offset, limit) => page.slice(offset, offset + limit),
    })
    expect(result.total).toBe(100)
    expect(mockQueries.filter((entity) => entity === StaffTimeTask)).toHaveLength(1)
    expect(mockQueries.filter((entity) => entity === StaffTimeProjectMember)).toHaveLength(1)
  })

  it.each(['read', 'delete'] as const)('answers %s of a single file by project membership', async (action) => {
    const evaluate = (sub: string) => evaluateAttachmentAccess({
      auth: authFor(sub), attachment: attachments[0], partition, action,
      context: createAttachmentAccessContext(container), requireAuthForPublic: true, requireParentEntityAccess: true,
    })
    await expect(evaluate(memberUser)).resolves.toMatchObject({ ok: true })
    await expect(evaluate(managerUser)).resolves.toMatchObject({ ok: true })
    await expect(evaluate(outsiderUser)).resolves.toMatchObject({ ok: false, status: 404 })
  })

  it('denies staff files when the declared resolver is not registered', async () => {
    registerAttachmentAccessResolvers([{ moduleId: 'staff', resolvers: [], protectedTargets: protectedAttachmentTargets }])
    await expect(evaluateAttachmentAccess({
      auth: authFor(managerUser), attachment: attachments[0], partition, action: 'read',
      context: createAttachmentAccessContext(container),
    })).resolves.toMatchObject({ ok: false, status: 403 })
  })
})
