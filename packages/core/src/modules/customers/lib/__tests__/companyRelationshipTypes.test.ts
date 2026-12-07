import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerCompanyRelationshipType, CustomerDictionaryEntry, type CustomerEntity } from '../../data/entities'
import { COMPANY_RELATIONSHIP_TYPE_KIND } from '../companyRelationshipTypeConstants'
import {
  canonicalizeCompanyRelationshipTypes,
  loadCompanyRelationshipTypeRows,
  loadRelationshipTypesByCompanyIds,
  resolveAssignableCompanyRelationshipTypes,
  resolveCompanyRelationshipTypeOrganizationChain,
  stageCompanyRelationshipTypeReplacement,
  stageCompanyRelationshipTypeRestore,
  type CompanyRelationshipTypeRow,
} from '../companyRelationshipTypes'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => `translated:${key}` }),
}))

const scope = { tenantId: 'tenant', organizationId: 'local' }
const company = { ...scope, id: 'company' } as CustomerEntity
const em = {} as EntityManager
const find = jest.mocked(findWithDecryption)
const row = (value: string, id = value): CompanyRelationshipTypeRow => ({
  id, value, createdAt: new Date('2026-01-03T22:00:00Z'),
})
const entry = (value: string, organizationId: string) => ({ value, label: `${organizationId} label`, organizationId })

function hierarchyContainer(ancestors: string[] | null) {
  const resolveAncestorIds = jest.fn(async () => ancestors)
  const container = createContainer()
  container.register({ organizationHierarchyService: asValue({ resolveAncestorIds }) })
  return { container, resolveAncestorIds }
}

function stagingManager() {
  const manager = {
    create: jest.fn((_entity: unknown, data: object) => data),
    persist: jest.fn(),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    remove: jest.fn(),
  }
  return { manager, em: manager as unknown as EntityManager }
}

beforeEach(() => find.mockReset())

describe('company relationship types in an organization', () => {
  it('uses the selected organization and nearest ancestors first without mutating the hierarchy result', async () => {
    const ancestors = ['root', 'parent']
    const { container, resolveAncestorIds } = hierarchyContainer(ancestors)
    await expect(resolveCompanyRelationshipTypeOrganizationChain(container, scope)).resolves.toEqual(['local', 'parent', 'root'])
    expect(resolveAncestorIds).toHaveBeenCalledWith(scope)
    expect(ancestors).toEqual(['root', 'parent'])
  })

  it('fails closed with a translated error before reading any dictionary entries', async () => {
    const { container } = hierarchyContainer(null)
    await expect(resolveAssignableCompanyRelationshipTypes(em, container, scope)).rejects.toMatchObject({
      status: 403, body: { error: 'translated:customers.errors.organization_forbidden' },
    })
    expect(find).not.toHaveBeenCalled()
  })

  it('selects the nearest entry for each normalized token, independently of dictionary row order', async () => {
    const { container } = hierarchyContainer(['root', 'parent'])
    find.mockResolvedValue([
      entry('RESELLER', 'root'), entry(' Partner ', 'local'), entry('partner', 'root'),
      entry('Supplier', 'parent'), entry('supplier', 'root'), entry('partner', 'parent'), entry('sibling-only', 'sibling'),
    ])
    const result = await resolveAssignableCompanyRelationshipTypes(em, container, scope)
    expect(find).toHaveBeenCalledWith(em, CustomerDictionaryEntry, {
      tenantId: scope.tenantId, organizationId: { $in: ['local', 'parent', 'root'] }, kind: COMPANY_RELATIONSHIP_TYPE_KIND,
    }, expect.anything(), scope)
    expect(result).toEqual(new Map([
      ['reseller', entry('RESELLER', 'root')], ['partner', entry(' Partner ', 'local')], ['supplier', entry('Supplier', 'parent')],
    ]))
  })
})

describe('company relationship type assignments', () => {
  it('loads one scoped company and maps the rows into code-point order for snapshots', async () => {
    const values = ['𐀀', 'supplier', '\uE000', 'partner']
    find.mockResolvedValue(values.map((value) => ({ ...row(value), relationshipType: value })))
    await expect(loadCompanyRelationshipTypeRows(em, { companyEntityId: company.id, ...scope })).resolves.toEqual(
      ['partner', 'supplier', '\uE000', '𐀀'].map((value) => row(value)),
    )
    expect(find).toHaveBeenCalledWith(em, CustomerCompanyRelationshipType, { ...scope, company: company.id }, undefined, scope)
  })

  it('deduplicates requests and accepts retained entries after dictionary deletion', () => {
    const assignable = new Map([['partner', entry('Partner', 'parent')]])
    expect(canonicalizeCompanyRelationshipTypes(
      [' retired ', ' Partner ', 'PARTNER', ' B ', 'a', 'b'], assignable, [row('retired')],
    )).toEqual({ tokens: ['partner', 'retired'], unknown: ['a', 'b'] })
  })

  it('stages only differences and captures stable row IDs and dates for undo', () => {
    const { em, manager } = stagingManager()
    const retained = row('supplier')
    const removed = row('reseller')
    const current = [retained, removed]
    const result = stageCompanyRelationshipTypeReplacement(em, company, ['supplier', 'partner', 'partner'], current)
    expect(result.changed).toBe(true)
    expect(result.before).toEqual([removed, retained])
    expect(current).toEqual([retained, removed])
    const [added, same] = result.after
    expect(same).toBe(retained)
    expect(added).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), createdAt: expect.any(Date), value: 'partner' })
    expect(manager.getReference).toHaveBeenCalledWith(CustomerCompanyRelationshipType, removed.id)
    expect(manager.remove.mock.calls).toEqual([[{ id: removed.id }]])
    const newRow = { ...scope, company, id: added.id, createdAt: added.createdAt, relationshipType: 'partner' }
    expect(manager.create.mock.calls).toEqual([[CustomerCompanyRelationshipType, newRow]])
    expect(manager.persist).toHaveBeenCalledWith(newRow)
  })

  it('leaves rows and identities alone when only the input order differs', () => {
    const { em, manager } = stagingManager()
    const current = [row('partner'), row('supplier')]
    expect(stageCompanyRelationshipTypeReplacement(em, company, ['supplier', 'partner'], current)).toEqual({
      before: current, after: current, changed: false,
    })
    expect(manager.create).not.toHaveBeenCalled()
    expect(manager.remove).not.toHaveBeenCalled()
    expect(stageCompanyRelationshipTypeReplacement(em, company, [], current)).toEqual({ before: current, after: [], changed: true })
    expect(manager.remove).toHaveBeenCalledTimes(2)
  })

  it('lets undo flush a reassigned token before restoring its original ID and date', async () => {
    const { em, manager } = stagingManager()
    const keep = row('unchanged')
    const original = row('partner', 'original')
    const reassigned = row('partner', 'reassigned')
    const flush = jest.fn(async () => undefined)
    Object.assign(manager, { flush })
    expect(stageCompanyRelationshipTypeRestore(em, company, [keep], [keep, reassigned])).toEqual({ removed: 1, inserted: 0 })
    expect(manager.remove.mock.calls).toEqual([[{ id: reassigned.id }]])
    expect(manager.create).not.toHaveBeenCalled()
    await em.flush()
    expect(stageCompanyRelationshipTypeRestore(em, company, [original, keep], [keep])).toEqual({ removed: 0, inserted: 1 })
    expect(manager.remove.mock.invocationCallOrder[0]).toBeLessThan(flush.mock.invocationCallOrder[0])
    expect(flush.mock.invocationCallOrder[0]).toBeLessThan(manager.create.mock.invocationCallOrder[0])
    expect(manager.create.mock.calls).toEqual([[CustomerCompanyRelationshipType, {
      ...scope, company, id: original.id, relationshipType: original.value, createdAt: original.createdAt,
    }]])
    expect(manager.persist).toHaveBeenCalledTimes(1)
    expect(stageCompanyRelationshipTypeRestore(em, company, [original, keep], [keep, original])).toEqual({ removed: 0, inserted: 0 })
  })
})

describe('loadRelationshipTypesByCompanyIds', () => {
  it('hydrates exports in 1000-company chunks, includes child organizations and sorts each array', async () => {
    const ids = Array.from({ length: 1_001 }, (_, index) => String(index))
    const organizationIds = [scope.organizationId, 'child']
    find.mockResolvedValueOnce([
      { company: { id: '0' }, relationshipType: 'supplier' },
      { company: { id: '0' }, relationshipType: 'partner' },
    ]).mockResolvedValueOnce([{ company: { id: '1000' }, relationshipType: 'reseller' }])
    const result = await loadRelationshipTypesByCompanyIds(em, { tenantId: scope.tenantId, organizationIds, companyIds: [...ids, '0'] })
    expect(result).toEqual(new Map([['0', ['partner', 'supplier']], ['1000', ['reseller']]]))
    expect(find.mock.calls.map((call) => call[2])).toEqual([ids.slice(0, 1000), ['1000']].map((chunk) => ({
      tenantId: scope.tenantId, organizationId: { $in: organizationIds }, company: { $in: chunk },
    })))
  })

  it('applies tenant-only scope for unrestricted lists and skips empty inputs or empty grants', async () => {
    find.mockResolvedValue([])
    const input = { tenantId: scope.tenantId, organizationIds: null, companyIds: ['company'] }
    await loadRelationshipTypesByCompanyIds(em, input)
    expect(find.mock.calls[0][2]).toEqual({ tenantId: scope.tenantId, company: { $in: input.companyIds } })
    await expect(loadRelationshipTypesByCompanyIds(em, { ...input, organizationIds: [] })).resolves.toEqual(new Map())
    await expect(loadRelationshipTypesByCompanyIds(em, { ...input, companyIds: [] })).resolves.toEqual(new Map())
    expect(find).toHaveBeenCalledTimes(1)
  })
})
