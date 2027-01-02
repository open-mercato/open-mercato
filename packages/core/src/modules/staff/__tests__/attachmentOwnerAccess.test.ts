import fs from 'node:fs'
import path from 'node:path'
import { resolveEntityAclRequirement } from '@open-mercato/core/modules/entities/lib/entityAcl'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../data/attachment-access'

/**
 * Attachments of a record follow the rows its own routes show. Only entities with
 * an access requirement in the entity ACL can own attachments, so each of those is
 * classified here. Giving an entity its first ACL requirement fails this test until
 * somebody decides whether its rows are narrowed per user.
 */
const ROW_NARROWED_OWNERS = [
  'staff:staff_time_task',
  'staff:staff_time_project',
  'staff:staff_time_entry',
  'staff:staff_time_report',
]
const OWNERS_SHARED_WITH_ALL_VIEWERS = ['staff:staff_team_member', 'staff:staff_time_tag']

const NARROWING_HELPERS = /\b(resolveListProjectAccess|resolveStaffProjectAccess|resolveProjectAccess|assertProjectAccess|assertReportProjectAccess|getOwnStaffMemberIds|getStaffMembersByUserId)\b/
const moduleRoot = path.resolve(__dirname, '..')

function toEntityId(className: string): string {
  return `staff:${className.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`
}

const entityIds = [...fs.readFileSync(path.join(moduleRoot, 'data/entities.ts'), 'utf8').matchAll(/^export class (\w+)/gm)]
  .map((match) => toEntityId(match[1]))
const attachmentOwners = entityIds.filter((entityId) => resolveEntityAclRequirement(entityId) !== null)

function listSourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(directory, entry.name)
    if (entry.isDirectory()) return entry.name.startsWith('__') ? [] : listSourceFiles(fullPath)
    return entry.name.endsWith('.ts') ? [fullPath] : []
  })
}

function readNarrowedEntityIds(): string[] {
  return listSourceFiles(path.join(moduleRoot, 'api')).flatMap((file) => {
    const source = fs.readFileSync(file, 'utf8')
    if (!NARROWING_HELPERS.test(source)) return []
    return [...source.matchAll(/entityId: (?:'(staff:\w+)'|E\.staff\.(\w+))/g)].map((match) => match[1] ?? `staff:${match[2]}`)
  })
}

describe('staff attachment owners', () => {
  it('finds the entities and the routes it checks', () => {
    expect(entityIds).toEqual(expect.arrayContaining([...ROW_NARROWED_OWNERS, ...OWNERS_SHARED_WITH_ALL_VIEWERS]))
    expect(readNarrowedEntityIds()).toEqual(expect.arrayContaining(ROW_NARROWED_OWNERS))
  })

  it('classifies every entity that can own attachments', () => {
    expect([...attachmentOwners].sort()).toEqual([...ROW_NARROWED_OWNERS, ...OWNERS_SHARED_WITH_ALL_VIEWERS].sort())
  })

  it('does not classify an entity as shared when a route narrows its rows', () => {
    const narrowed = new Set(readNarrowedEntityIds())
    expect(OWNERS_SHARED_WITH_ALL_VIEWERS.filter((entityId) => narrowed.has(entityId))).toEqual([])
  })

  it.each(ROW_NARROWED_OWNERS)('protects the attachments of %s in every partition and for every action', (entityId) => {
    const resolver = attachmentAccessResolvers.find((candidate) => candidate.targetEntity === entityId)
    expect(resolver).toMatchObject({ targetPartition: '*' })
    expect(resolver?.actions).toBeUndefined()
    expect(protectedAttachmentTargets).toContainEqual({ resolverId: resolver?.id, targetPartition: '*', targetEntity: entityId })
  })
})
