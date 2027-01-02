import { resolveEntityAclRequirement } from '@open-mercato/core/modules/entities/lib/entityAcl'
import fs from 'node:fs'
import path from 'node:path'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../data/attachment-access'

/**
 * Attachments of a record follow the rows its own routes show. Only entities with an
 * access requirement in the entity ACL or a resolver can own attachments, so each of
 * those is classified here. Giving an entity its first ACL requirement fails this test
 * until somebody decides whether its rows are narrowed per user.
 */
const OWNERS_WITH_RESOLVER = [
  'customers:customer_entity',
  'customers:customer_deal',
  'customers:customer_interaction',
]
const OWNERS_SHARED_WITH_ALL_VIEWERS = [
  'customers:customer_person_profile',
  'customers:customer_company_profile',
  'customers:customer_activity',
  'customers:customer_address',
]

const moduleRoot = path.resolve(__dirname, '..')
const entitySource = fs.readFileSync(path.join(moduleRoot, 'data/entities.ts'), 'utf8')
const entities = entitySource.split(/^(?=export class )/m).flatMap((source) => {
  const className = /^export class (\w+)/.exec(source)?.[1]
  return className
    ? [{ id: `customers:${className.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`, source }]
    : []
})
const resolverOwners = attachmentAccessResolvers.map((resolver) => resolver.targetEntity)

describe('customers attachment owners', () => {
  it('classifies every entity that can own attachments', () => {
    const owners = entities
      .map((entity) => entity.id)
      .filter((id) => resolveEntityAclRequirement(id) !== null || resolverOwners.includes(id))
    expect(owners.sort()).toEqual([...OWNERS_WITH_RESOLVER, ...OWNERS_SHARED_WITH_ALL_VIEWERS].sort())
  })

  it('does not classify an entity as shared when its rows carry a visibility setting', () => {
    const restricted = entities.filter((entity) => /^\s+visibility\??:/m.test(entity.source)).map((entity) => entity.id)
    expect(restricted).toContain('customers:customer_interaction')
    expect(OWNERS_SHARED_WITH_ALL_VIEWERS.filter((id) => restricted.includes(id))).toEqual([])
  })

  it.each(OWNERS_WITH_RESOLVER)('protects the attachments of %s in every partition and for every action', (entityId) => {
    const resolver = attachmentAccessResolvers.find((candidate) => candidate.targetEntity === entityId)
    expect(resolver).toMatchObject({ targetPartition: '*' })
    expect(resolver?.actions).toBeUndefined()
    expect(protectedAttachmentTargets).toContainEqual({ resolverId: resolver?.id, targetPartition: '*', targetEntity: entityId })
  })
})
