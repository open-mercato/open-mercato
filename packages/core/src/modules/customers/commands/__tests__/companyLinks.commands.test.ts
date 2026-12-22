jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string, params?: Record<string, unknown>) =>
      (fallback ?? _key).replace(/\{\{(\w+)\}\}/g, (match, name) => (params && name in params ? String(params[name]) : match)),
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(async (
    manager: { find: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
    entity: unknown, where: unknown, options?: unknown,
  ) => manager.find(entity, where, options)),
  findOneWithDecryption: jest.fn(async (
    manager: { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
    entity: unknown, where: unknown, options?: unknown,
  ) => manager.findOne(entity, where, options)),
}))

import { randomUUID } from 'node:crypto'
import { CommandBus, type CommandHandler, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  createCompanyLinkTypeCommand,
  deleteCompanyLinkTypeCommand,
  updateCompanyLinkTypeCommand,
} from '../companyLinkTypes'
import { createCompanyLinkCommand, deleteCompanyLinkCommand, updateCompanyLinkCommand } from '../companyLinks'
import { MAX_COMPANY_LINKS } from '../../lib/companyLinks'
import { CustomerCompanyLink, CustomerCompanyLinkType, CustomerEntity } from '../../data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'

const ORG_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ORG_ID = 'dddddddd-0000-4000-8000-00000000000f'
const FOREIGN_ORG_ID = 'eeeeeeee-0000-4000-8000-00000000000e'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_A = '3aaaaaaa-0000-4000-8000-00000000000a'
const COMPANY_B = '4bbbbbbb-0000-4000-8000-00000000000b'
const COMPANY_C = '5ccccccc-0000-4000-8000-00000000000c'
const LOADED_VERSION = new Date('2026-01-01T10:00:00.000Z')

type Row = {
  id: string
  tenantId: string
  organizationId: string
  updatedAt: Date
  deletedAt: Date | null
  [key: string]: unknown
}

type Where = Record<string, unknown>

type Store = {
  types: Map<string, Row>
  links: Map<string, Row>
  companies: Map<string, Row>
  activeLinksPerCompany?: number
  cycle: boolean
}

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected === null) return actual === null || actual === undefined
  if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
    const operators = expected as Record<string, unknown>
    if ('$ne' in operators) return operators.$ne === null ? actual !== null && actual !== undefined : actual !== operators.$ne
    if ('$in' in operators) return (operators.$in as unknown[]).includes(actual)
    if ('$gt' in operators) return typeof actual === 'string' && actual > String(operators.$gt)
    if ('$eq' in operators) return actual === operators.$eq
    return false
  }
  return actual === expected
}

function matches(row: Row, where: Where): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === '$or') return (expected as Where[]).some((branch) => matches(row, branch))
    return matchesValue(row[key], expected)
  })
}

function tableFor(store: Store, ctor: unknown): Map<string, Row> | null {
  if (ctor === CustomerCompanyLinkType) return store.types
  if (ctor === CustomerCompanyLink) return store.links
  if (ctor === CustomerEntity) return store.companies
  return null
}

function makeStore(): Store {
  const companies = new Map<string, Row>()
  for (const id of [COMPANY_A, COMPANY_B, COMPANY_C]) {
    companies.set(id, { id, tenantId: TENANT_ID, organizationId: ORG_ID, kind: 'company', displayName: `Company ${id.slice(0, 1)}`, updatedAt: LOADED_VERSION, deletedAt: null })
  }
  return { types: new Map(), links: new Map(), companies, cycle: false }
}

function makeEm(store: Store) {
  const em: Record<string, unknown> = {
    fork: jest.fn(() => em),
    findOne: jest.fn(async (ctor: unknown, where: Where) => {
      if (ctor === Organization) return where.id === FOREIGN_ORG_ID ? null : { id: where.id }
      const table = tableFor(store, ctor)
      if (!table) return null
      return Array.from(table.values()).find((row) => matches(row, where)) ?? null
    }),
    find: jest.fn(async (ctor: unknown, where: Where) => {
      const table = tableFor(store, ctor)
      return table ? Array.from(table.values()).filter((row) => matches(row, where)) : []
    }),
    count: jest.fn(async (ctor: unknown, where: Where) => {
      const table = tableFor(store, ctor)
      return table ? Array.from(table.values()).filter((row) => matches(row, where)).length : 0
    }),
    execute: jest.fn(async (sql: string, params: unknown[]) => {
      if (!sql.includes('as company_id')) return [{ reaches_child: store.cycle, max_depth: store.cycle ? 1 : 0 }]
      const active = Array.from(store.links.values()).filter((row) => !row.deletedAt)
      return Array.from(store.companies.keys())
        .filter((id) => params.includes(id))
        .map((id) => ({
          company_id: id,
          count: store.activeLinksPerCompany ?? active.filter((row) => row.sourceCompanyEntityId === id || row.targetCompanyEntityId === id).length,
        }))
    }),
    create: jest.fn((_ctor: unknown, values: Record<string, unknown>) => ({
      id: randomUUID(),
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      ...values,
    })),
    persist: jest.fn((row: Row) => {
      const table = 'sourceCompanyEntityId' in row ? store.links : store.types
      table.set(row.id, row)
    }),
    getKysely: jest.fn(() => {
      const columns: Record<string, string> = { tenant_id: 'tenantId', organization_id: 'organizationId', deleted_at: 'deletedAt' }
      const where: Where = {}
      const query = {
        select: () => query,
        where: (column: string, operator: string, value: unknown) => {
          where[columns[column] ?? column] = operator === 'in' ? { $in: value } : value
          return query
        },
        orderBy: () => query,
        forNoKeyUpdate: () => query,
        execute: async () => Array.from(store.companies.values()).filter((row) => matches(row, where)),
      }
      return { selectFrom: () => query }
    }),
    flush: jest.fn(async () => undefined),
    begin: jest.fn(async () => undefined),
    commit: jest.fn(async () => undefined),
    rollback: jest.fn(async () => undefined),
  }
  return em
}

function makeCtx(store: Store, request?: Request): CommandRuntimeContext {
  const em = makeEm(store)
  const dataEngine = {
    setCustomFields: jest.fn(async () => undefined),
    emitOrmEntityEvent: jest.fn(async () => undefined),
    markOrmEntityChange: jest.fn(),
    flushOrmEntityChanges: jest.fn(async () => undefined),
  }
  return {
    container: {
      resolve: (token: string): unknown => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        throw new Error(`Unexpected DI token: ${token}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORG_ID },
    selectedOrganizationId: ORG_ID,
    organizationScope: null,
    organizationIds: null,
    request,
  } as unknown as CommandRuntimeContext
}

function addType(store: Store, dependencyType: 'equal' | 'parent_child', overrides: Partial<Row> = {}): Row {
  const id = randomUUID()
  const row: Row = {
    id,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    name: dependencyType === 'equal' ? 'Partner' : 'Franchise',
    normalizedName: dependencyType === 'equal' ? 'partner' : 'franchise',
    dependencyType,
    parentLabel: dependencyType === 'equal' ? null : 'Franchisor',
    childLabel: dependencyType === 'equal' ? null : 'Franchisee',
    updatedAt: LOADED_VERSION,
    deletedAt: null,
    ...overrides,
  }
  store.types.set(id, row)
  return row
}

function addLink(store: Store, type: Row, sourceId: string, targetId: string, overrides: Partial<Row> = {}): Row {
  const id = randomUUID()
  const row: Row = {
    id,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    linkTypeId: type.id,
    dependencyType: type.dependencyType,
    sourceCompanyEntityId: sourceId,
    targetCompanyEntityId: targetId,
    updatedAt: LOADED_VERSION,
    deletedAt: null,
    ...overrides,
  }
  store.links.set(id, row)
  return row
}

async function captureError(promise: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    await promise
  } catch (error) {
    if (isCrudHttpError(error)) return { status: error.status, body: error.body as Record<string, unknown> }
    throw error
  }
  throw new Error('expected the promise to reject')
}

async function runWithLog<TResult>(
  command: CommandHandler<unknown, TResult>,
  input: unknown,
  ctx: CommandRuntimeContext,
): Promise<{ result: TResult; logEntry: { commandPayload: unknown } }> {
  const result = await command.execute(input, ctx)
  const log = (await command.buildLog!({ input, result, ctx } as never)) as { payload: unknown }
  return { result, logEntry: { commandPayload: JSON.parse(JSON.stringify(log.payload)) } }
}

function asHandler<TInput, TResult>(command: CommandHandler<TInput, TResult>): CommandHandler<unknown, TResult> {
  return command as unknown as CommandHandler<unknown, TResult>
}

const createType = asHandler(createCompanyLinkTypeCommand)
const updateType = asHandler(updateCompanyLinkTypeCommand)
const deleteType = asHandler(deleteCompanyLinkTypeCommand)
const createLink = asHandler(createCompanyLinkCommand)
const updateLink = asHandler(updateCompanyLinkCommand)
const deleteLink = asHandler(deleteCompanyLinkCommand)

const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }

describe('customers.company_link_types.create', () => {
  it('refuses an organization that is not a live organization of the tenant, even for unrestricted users', async () => {
    const store = makeStore()
    const ctx = { ...makeCtx(store), auth: { sub: 'root', tenantId: TENANT_ID, orgId: ORG_ID, isSuperAdmin: true } } as unknown as CommandRuntimeContext
    const error = await captureError(createType.execute({ tenantId: TENANT_ID, organizationId: FOREIGN_ORG_ID, name: 'Partner', dependencyType: 'equal' } as never, ctx))
    expect(error.status).toBe(403)
    expect(store.types.size).toBe(0)
    const em = ctx.container.resolve('em') as { findOne: jest.Mock }
    expect(em.findOne).toHaveBeenCalledWith(Organization, { id: FOREIGN_ORG_ID, tenant: TENANT_ID, deletedAt: null }, expect.anything())
  })

  it('stores a normalized name and nulls labels for an equal type', async () => {
    const store = makeStore()
    const { linkTypeId } = await createType.execute({ ...scope, name: '  Strategic Partner ', dependencyType: 'equal', parentLabel: 'x' }, makeCtx(store))
    expect(store.types.get(linkTypeId)).toMatchObject({
      name: 'Strategic Partner',
      normalizedName: 'strategic partner',
      dependencyType: 'equal',
      parentLabel: null,
      childLabel: null,
    })
  })

  it('rejects a live duplicate name', async () => {
    const store = makeStore()
    addType(store, 'equal')
    const error = await captureError(createType.execute({ ...scope, name: 'PARTNER', dependencyType: 'equal' }, makeCtx(store)))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_type_duplicate_name' } })
  })

  it('soft-deletes the type on undo and restores the same id on redo', async () => {
    const store = makeStore()
    const ctx = makeCtx(store)
    const { result, logEntry } = await runWithLog(createType, { ...scope, name: 'Partner', dependencyType: 'equal' }, ctx)
    await createType.undo!({ logEntry, ctx } as never)
    expect(store.types.get(result.linkTypeId)?.deletedAt).toBeInstanceOf(Date)
    const redone = await createType.redo!({ logEntry, ctx } as never)
    expect(redone).toEqual({ linkTypeId: result.linkTypeId })
    expect(store.types.get(result.linkTypeId)?.deletedAt).toBeNull()
  })

  it('refuses to undo the create after the type was changed later', async () => {
    const store = makeStore()
    const ctx = makeCtx(store)
    const { result, logEntry } = await runWithLog(createType, { ...scope, name: 'Partner', dependencyType: 'equal' }, ctx)
    const type = store.types.get(result.linkTypeId)!
    await updateType.execute({ id: type.id, name: 'Alliance' }, ctx)
    type.updatedAt = new Date(type.updatedAt.getTime() + 1000)
    const error = await captureError(createType.undo!({ logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(type.deletedAt).toBeNull()
  })

  it('refuses to undo the create while relationships use the type', async () => {
    const store = makeStore()
    const ctx = makeCtx(store)
    const { result, logEntry } = await runWithLog(createType, { ...scope, name: 'Partner', dependencyType: 'equal' }, ctx)
    const type = store.types.get(result.linkTypeId)!
    addLink(store, type, COMPANY_A, COMPANY_B)
    addLink(store, type, COMPANY_A, COMPANY_C)
    const error = await captureError(createType.undo!({ logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_type_in_use', count: 2 } })
    expect(type.deletedAt).toBeNull()
  })
})

describe('customers.company_link_types.update', () => {
  it('locks the dependency type while relationships use the type', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    addLink(store, type, COMPANY_A, COMPANY_B)
    const error = await captureError(
      updateType.execute({ id: type.id, dependencyType: 'parent_child', parentLabel: 'Parent', childLabel: 'Child' }, makeCtx(store)),
    )
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_type_dependency_type_locked', count: 1 } })
    expect(type.dependencyType).toBe('equal')
  })

  it('still renames a type in use and allows a dependency change once it is unused', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const link = addLink(store, type, COMPANY_A, COMPANY_B)
    await updateType.execute({ id: type.id, name: 'Alliance' }, makeCtx(store))
    expect(type).toMatchObject({ name: 'Alliance', normalizedName: 'alliance', dependencyType: 'equal' })
    link.deletedAt = new Date()
    await updateType.execute({ id: type.id, dependencyType: 'parent_child', parentLabel: 'Parent', childLabel: 'Child' }, makeCtx(store))
    expect(type).toMatchObject({ dependencyType: 'parent_child', parentLabel: 'Parent', childLabel: 'Child' })
  })

  it('requires labels when switching to parent_child and clears them when switching to equal', async () => {
    const store = makeStore()
    const equal = addType(store, 'equal')
    const error = await captureError(updateType.execute({ id: equal.id, dependencyType: 'parent_child', parentLabel: 'Parent' }, makeCtx(store)))
    expect(error).toMatchObject({ status: 400, body: { code: 'company_link_type_labels_required' } })
    const parentChild = addType(store, 'parent_child', { name: 'Managed by', normalizedName: 'managed by' })
    await updateType.execute({ id: parentChild.id, dependencyType: 'equal' }, makeCtx(store))
    expect(parentChild).toMatchObject({ dependencyType: 'equal', parentLabel: null, childLabel: null })
  })

  it('rejects a stale optimistic-lock version', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const request = new Request('http://localhost/api/customers/company-link-types', {
      method: 'PUT',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2025-12-31T10:00:00.000Z' },
    })
    await expect(updateType.execute({ id: type.id, name: 'Renamed' }, makeCtx(store, request))).rejects.toMatchObject({ status: 409 })
    expect(type.name).toBe('Partner')
  })

  it('restores the previous values on undo and refuses once the row changed again', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(updateType, { id: type.id, name: 'Alliance' }, ctx)
    await updateType.undo!({ logEntry, ctx } as never)
    expect(type).toMatchObject({ name: 'Partner', normalizedName: 'partner' })

    const second = await runWithLog(updateType, { id: type.id, name: 'Alliance' }, ctx)
    await updateType.execute({ id: type.id, name: 'Ally' }, ctx)
    const error = await captureError(updateType.undo!({ logEntry: second.logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(type.name).toBe('Ally')
  })
})

describe('customers.company_link_types.delete', () => {
  it('refuses to delete a type in use and reports the count', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    addLink(store, type, COMPANY_A, COMPANY_B)
    addLink(store, type, COMPANY_B, COMPANY_C)
    addLink(store, type, COMPANY_A, COMPANY_C, { deletedAt: new Date() })
    const error = await captureError(deleteType.execute({ id: type.id }, makeCtx(store)))
    expect(error).toMatchObject({
      status: 409,
      body: { code: 'company_link_type_in_use', count: 2, error: 'This relationship type is in use (relationships: 2). Remove them first.' },
    })
    expect(type.deletedAt).toBeNull()
  })

  it('soft-deletes an unused type and restores it on undo unless the name was reused', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteType, { id: type.id }, ctx)
    expect(type.deletedAt).toBeInstanceOf(Date)
    await deleteType.undo!({ logEntry, ctx } as never)
    expect(type.deletedAt).toBeNull()

    const again = await runWithLog(deleteType, { id: type.id }, ctx)
    addType(store, 'equal')
    const error = await captureError(deleteType.undo!({ logEntry: again.logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_type_duplicate_name' } })
    expect(type.deletedAt).toBeInstanceOf(Date)
  })

  it('answers 404 for an unknown type', async () => {
    const error = await captureError(deleteType.execute({ id: randomUUID() }, makeCtx(makeStore())))
    expect(error).toMatchObject({ status: 404, body: { code: 'company_link_type_not_found' } })
  })
})

describe('customers.company_links.create', () => {
  it('stores an equal pair in canonical order and copies the dependency type', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const { linkId } = await createLink.execute({ ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_B.toUpperCase(), targetCompanyId: COMPANY_A }, makeCtx(store))
    expect(store.links.get(linkId)).toMatchObject({
      linkTypeId: type.id,
      dependencyType: 'equal',
      sourceCompanyEntityId: COMPANY_A,
      targetCompanyEntityId: COMPANY_B,
    })
  })

  it('keeps a parent_child pair with the source as parent', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    const { linkId } = await createLink.execute({ ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_C, targetCompanyId: COMPANY_A }, makeCtx(store))
    expect(store.links.get(linkId)).toMatchObject({ sourceCompanyEntityId: COMPANY_C, targetCompanyEntityId: COMPANY_A, dependencyType: 'parent_child' })
  })

  it('rejects a self relation regardless of id case', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const error = await captureError(
      createLink.execute({ ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_A.toUpperCase() }, makeCtx(store)),
    )
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_self' } })
  })

  it('rejects the insert once a company holds the maximum number of relationships', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    store.activeLinksPerCompany = MAX_COMPANY_LINKS
    const error = await captureError(createLink.execute({ ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }, makeCtx(store)))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_cardinality_limit', limit: MAX_COMPANY_LINKS } })
    expect(store.links.size).toBe(0)
  })

  it('rejects a deleted type and a missing company with 404', async () => {
    const store = makeStore()
    const deletedType = addType(store, 'equal', { deletedAt: new Date() })
    const liveType = addType(store, 'equal', { name: 'Vendor', normalizedName: 'vendor' })
    const typeError = await captureError(
      createLink.execute({ ...scope, linkTypeId: deletedType.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }, makeCtx(store)),
    )
    expect(typeError).toMatchObject({ status: 404, body: { code: 'company_link_type_not_found' } })
    const companyError = await captureError(
      createLink.execute({ ...scope, linkTypeId: liveType.id, sourceCompanyId: COMPANY_A, targetCompanyId: randomUUID() }, makeCtx(store)),
    )
    expect(companyError).toMatchObject({ status: 404, body: { code: 'company_link_company_not_found' } })
  })

  it('rejects a second parent of the same type', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    addLink(store, type, COMPANY_A, COMPANY_C)
    const error = await captureError(createLink.execute({ ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_C }, makeCtx(store)))
    expect(error).toMatchObject({
      status: 409,
      body: { code: 'company_link_parent_exists' },
    })
  })

  it('lets a parent hold several children of the same type', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    await createLink.execute({ ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }, makeCtx(store))
    await createLink.execute({ ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_C }, makeCtx(store))
    expect(store.links.size).toBe(2)
  })

  it('soft-deletes on undo, re-validates on redo, and refuses an undo after a later change', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const ctx = makeCtx(store)
    const { result, logEntry } = await runWithLog(createLink, { ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }, ctx)
    const row = store.links.get(result.linkId)!
    await createLink.undo!({ logEntry, ctx } as never)
    expect(row.deletedAt).toBeInstanceOf(Date)

    store.activeLinksPerCompany = MAX_COMPANY_LINKS
    const redoError = await captureError(createLink.redo!({ logEntry, ctx } as never))
    expect(redoError.body.code).toBe('company_link_cardinality_limit')
    expect(row.deletedAt).toBeInstanceOf(Date)
    store.activeLinksPerCompany = undefined
    await createLink.redo!({ logEntry, ctx } as never)
    expect(row.deletedAt).toBeNull()

    const second = await runWithLog(createLink, { ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_C }, ctx)
    const secondRow = store.links.get(second.result.linkId)!
    await updateLink.execute({ id: secondRow.id, linkTypeId: addType(store, 'equal', { name: 'Supplier', normalizedName: 'supplier' }).id }, ctx)
    const undoError = await captureError(createLink.undo!({ logEntry: second.logEntry, ctx } as never))
    expect(undoError).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(secondRow.deletedAt).toBeNull()
  })
})

describe('customers.company_links.update', () => {
  it('reports a concurrent type change without a version header as a changed relationship', async () => {
    const store = makeStore()
    const partner = addType(store, 'equal')
    const supplier = addType(store, 'equal', { name: 'Supplier', normalizedName: 'supplier' })
    const link = addLink(store, partner, COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const em = ctx.container.resolve('em') as { findOne: jest.Mock }
    const readRow = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation(async (ctor: unknown, where: Where, options?: { lockMode?: unknown }) => {
      if (ctor === CustomerCompanyLink && options?.lockMode) link.linkTypeId = supplier.id
      return readRow(ctor, where, options)
    })
    const error = await captureError(updateLink.execute({ id: link.id, linkTypeId: partner.id }, ctx))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_changed' } })
  })

  it('reports a concurrent type change as a stale optimistic-lock version', async () => {
    const store = makeStore()
    const partner = addType(store, 'equal')
    const supplier = addType(store, 'equal', { name: 'Supplier', normalizedName: 'supplier' })
    const link = addLink(store, partner, COMPANY_A, COMPANY_B)
    const request = new Request('http://localhost/api/customers/company-links', {
      method: 'PUT',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: LOADED_VERSION.toISOString() },
    })
    const ctx = makeCtx(store, request)
    const em = ctx.container.resolve('em') as { findOne: jest.Mock }
    const readRow = em.findOne.getMockImplementation()!
    em.findOne.mockImplementation(async (ctor: unknown, where: Where, options?: { lockMode?: unknown }) => {
      if (ctor === CustomerCompanyLink && options?.lockMode) {
        link.linkTypeId = supplier.id
        link.updatedAt = new Date(LOADED_VERSION.getTime() + 1000)
      }
      return readRow(ctor, where, options)
    })
    const error = await captureError(updateLink.execute({ id: link.id, linkTypeId: partner.id }, ctx))
    expect(error.status).toBe(409)
    expect(error.body.code).not.toBe('company_link_replay_conflict')
  })

  it('requires both companies when the direction is sent', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    const link = addLink(store, type, COMPANY_A, COMPANY_B)
    const error = await captureError(updateLink.execute({ id: link.id, sourceCompanyId: COMPANY_B }, makeCtx(store)))
    expect(error).toMatchObject({ status: 400, body: { code: 'company_link_direction_required' } })
  })

  it('requires an explicit direction when switching from equal to parent_child', async () => {
    const store = makeStore()
    const equal = addType(store, 'equal')
    const parentChild = addType(store, 'parent_child')
    const link = addLink(store, equal, COMPANY_A, COMPANY_B)
    const error = await captureError(updateLink.execute({ id: link.id, linkTypeId: parentChild.id }, makeCtx(store)))
    expect(error).toMatchObject({ status: 400, body: { code: 'company_link_direction_required' } })
    await updateLink.execute({ id: link.id, linkTypeId: parentChild.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A }, makeCtx(store))
    expect(link).toMatchObject({
      linkTypeId: parentChild.id,
      dependencyType: 'parent_child',
      sourceCompanyEntityId: COMPANY_B,
      targetCompanyEntityId: COMPANY_A,
    })
  })

  it('refuses to change the company pair', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    const link = addLink(store, type, COMPANY_A, COMPANY_B)
    for (const body of [
      { id: link.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_C },
      { id: link.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_A },
    ]) {
      const error = await captureError(updateLink.execute(body, makeCtx(store)))
      expect(error).toMatchObject({ status: 400, body: { code: 'company_link_pair_changed' } })
    }
    expect(link).toMatchObject({ sourceCompanyEntityId: COMPANY_A, targetCompanyEntityId: COMPANY_B })
  })

  it('swaps a parent_child direction and re-canonicalizes when switching to equal', async () => {
    const store = makeStore()
    const parentChild = addType(store, 'parent_child')
    const equal = addType(store, 'equal')
    const link = addLink(store, parentChild, COMPANY_A, COMPANY_B)
    await updateLink.execute({ id: link.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A }, makeCtx(store))
    expect(link).toMatchObject({ sourceCompanyEntityId: COMPANY_B, targetCompanyEntityId: COMPANY_A })
    await updateLink.execute({ id: link.id, linkTypeId: equal.id }, makeCtx(store))
    expect(link).toMatchObject({ linkTypeId: equal.id, dependencyType: 'equal', sourceCompanyEntityId: COMPANY_A, targetCompanyEntityId: COMPANY_B })
  })

  it('restores the previous shape on undo and refuses once the row changed again', async () => {
    const store = makeStore()
    const parentChild = addType(store, 'parent_child')
    const link = addLink(store, parentChild, COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(updateLink, { id: link.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A }, ctx)
    await updateLink.undo!({ logEntry, ctx } as never)
    expect(link).toMatchObject({ sourceCompanyEntityId: COMPANY_A, targetCompanyEntityId: COMPANY_B })

    const second = await runWithLog(updateLink, { id: link.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A }, ctx)
    const agency = addType(store, 'parent_child', { name: 'Agency', normalizedName: 'agency' })
    await updateLink.execute({ id: link.id, linkTypeId: agency.id }, ctx)
    const error = await captureError(updateLink.undo!({ logEntry: second.logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(link).toMatchObject({ linkTypeId: agency.id, sourceCompanyEntityId: COMPANY_B, targetCompanyEntityId: COMPANY_A })
  })
})

describe('the audit log of a relationship', () => {
  it('belongs to both companies for a create, an update and a delete', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    const ctx = makeCtx(store)
    const readLog = async (command: CommandHandler<unknown, { linkId: string }>, input: Record<string, unknown>) => {
      const result = await command.execute(input, ctx)
      return { linkId: result.linkId, log: await command.buildLog!({ input, result, ctx } as never) }
    }
    const between = (parent: string, child: string) => ({
      resourceKind: 'customers.company_link',
      parentResourceKind: 'customers.company',
      parentResourceId: parent,
      relatedResourceKind: 'customers.company',
      relatedResourceId: child,
    })
    const created = await readLog(createLink, { ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B })
    expect(created.log).toMatchObject(between(COMPANY_A, COMPANY_B))
    const updated = await readLog(updateLink, { id: created.linkId, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A })
    expect(updated.log).toMatchObject(between(COMPANY_B, COMPANY_A))
    const deleted = await readLog(deleteLink, { id: created.linkId })
    expect(deleted.log).toMatchObject(between(COMPANY_B, COMPANY_A))
    expect([updated.log, deleted.log].map((log) => (log as { actionLabel: string }).actionLabel)).toEqual(['Update company relationship', 'Remove company relationship'])
    expect([updated.log, deleted.log].some((log) => 'changes' in (log as object))).toBe(false)
  })
})

describe('customers.company_links.delete', () => {
  it('rejects a stale optimistic-lock version', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const request = new Request('http://localhost/api/customers/company-links', {
      method: 'DELETE',
      headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: '2025-12-31T10:00:00.000Z' },
    })
    await expect(deleteLink.execute({ id: link.id }, makeCtx(store, request))).rejects.toMatchObject({ status: 409 })
    expect(link.deletedAt).toBeNull()
  })

  it('soft-deletes and restores on undo', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteLink, { id: link.id }, ctx)
    expect(link.deletedAt).toBeInstanceOf(Date)
    await deleteLink.undo!({ logEntry, ctx } as never)
    expect(link.deletedAt).toBeNull()
  })

  it('keeps the row deleted when the undo would give the child a second parent', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    const link = addLink(store, type, COMPANY_A, COMPANY_C)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteLink, { id: link.id }, ctx)
    addLink(store, type, COMPANY_B, COMPANY_C)
    const error = await captureError(deleteLink.undo!({ logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_parent_exists' } })
    expect(link.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses the undo when the row was removed again since the action', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteLink, { id: link.id }, ctx)
    link.deletedAt = new Date(link.deletedAt!.getTime() + 1000)
    const error = await captureError(deleteLink.undo!({ logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(link.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses the undo when the type changed its dependency since the delete', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const link = addLink(store, type, COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteLink, { id: link.id }, ctx)
    type.dependencyType = 'parent_child'
    const error = await captureError(deleteLink.undo!({ logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
  })

  it('locks types, companies and the relationship row in one order and with one statement each', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const em = ctx.container.resolve('em') as { findOne: jest.Mock; find: jest.Mock; getKysely: jest.Mock }
    const lockedEntities = () =>
      [em.find, em.findOne, em.getKysely]
        .flatMap((mock) => mock.mock.calls.map((call, index) => ({
          call: mock === em.getKysely ? [CustomerEntity, {}, { lockMode: 'no-key' }] : call,
          order: mock.mock.invocationCallOrder[index],
        })))
        .filter(({ call }) => (call[2] as { lockMode?: unknown } | undefined)?.lockMode !== undefined)
        .sort((left, right) => left.order - right.order)
        .map(({ call }) => call[0])
    const clearLocks = () => {
      em.find.mockClear()
      em.findOne.mockClear()
      em.getKysely.mockClear()
    }
    const removed = await runWithLog(deleteLink, { id: link.id }, ctx)
    clearLocks()
    await deleteLink.undo!({ logEntry: removed.logEntry, ctx } as never)
    expect(link.deletedAt).toBeNull()
    expect(lockedEntities()).toEqual([CustomerCompanyLinkType, CustomerEntity, CustomerCompanyLink])

    const created = await runWithLog(createLink, { ...scope, linkTypeId: link.linkTypeId as string, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_C }, ctx)
    await createLink.undo!({ logEntry: created.logEntry, ctx } as never)
    clearLocks()
    await createLink.redo!({ logEntry: created.logEntry, ctx } as never)
    expect(store.links.get(created.result.linkId)!.deletedAt).toBeNull()
    expect(lockedEntities()).toEqual([CustomerCompanyLinkType, CustomerEntity, CustomerCompanyLink])
  })

  it('answers relationship-not-found when the deleted row was purged before the undo', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteLink, { id: link.id }, ctx)
    store.links.delete(link.id as string)
    const error = await captureError(deleteLink.undo!({ logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 404, body: { code: 'company_link_not_found' } })
  })

  it('answers company-not-found when a company delete purged the row before the undo', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteLink, { id: link.id }, ctx)
    store.links.delete(link.id as string)
    store.companies.delete(COMPANY_B)
    const error = await captureError(deleteLink.undo!({ logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 404, body: { code: 'company_link_company_not_found' } })
  })

  it('answers 404 for an unknown relationship', async () => {
    const error = await captureError(deleteLink.execute({ id: randomUUID() }, makeCtx(makeStore())))
    expect(error).toMatchObject({ status: 404, body: { code: 'company_link_not_found' } })
  })
})

describe('redo through the command bus', () => {
  type LoggedEntry = CommandUndoLogEntry & { undoToken: string }

  function twoActors(store: Store) {
    const logs = new Map<string, LoggedEntry>()
    const actionLogService = {
      log: async (metadata: Record<string, unknown>) => {
        const entry = JSON.parse(JSON.stringify({ ...metadata, id: randomUUID() })) as LoggedEntry
        logs.set(entry.undoToken, entry)
        return entry
      },
      findByUndoToken: async (token: string) => logs.get(token) ?? null,
      claimForUndo: async () => true,
      claimForRedo: async () => true,
      markUndone: async () => undefined,
      releaseUndoClaim: async () => undefined,
      releaseRedoClaim: async () => true,
    }
    const busServices: Record<string, unknown> = { actionLogService, tenantEncryptionService: undefined }
    const actor = (sub: string) => {
      const base = makeCtx(store)
      const resolve = base.container.resolve.bind(base.container)
      return {
        ...base,
        auth: { ...base.auth, sub },
        container: { resolve: (token: string) => (token in busServices ? busServices[token] : resolve(token)) },
      } as unknown as CommandRuntimeContext
    }
    const bus = new CommandBus()
    return {
      bus,
      first: actor('11111111-aaaa-4aaa-8aaa-111111111111'),
      second: actor('22222222-bbbb-4bbb-8bbb-222222222222'),
    }
  }

  async function runAndUndo(bus: CommandBus, id: string, input: Record<string, unknown>, ctx: CommandRuntimeContext) {
    const { logEntry } = await bus.execute(id, { input, ctx })
    const entry = logEntry as unknown as LoggedEntry
    await bus.undo(entry.undoToken, ctx)
    return { input, ctx, redoLogEntry: entry }
  }

  const cases = [
    {
      command: 'customers.company_links.update',
      seed: (store: Store) => {
        const link = addLink(store, addType(store, 'parent_child'), COMPANY_A, COMPANY_B)
        return { row: link, input: { id: link.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A } }
      },
      editByOther: (store: Store, row: Row) => {
        const agency = addType(store, 'parent_child', { name: 'Agency', normalizedName: 'agency' })
        return { command: 'customers.company_links.update', input: { id: row.id, linkTypeId: agency.id }, kept: { linkTypeId: agency.id, deletedAt: null } }
      },
      redone: { sourceCompanyEntityId: COMPANY_B, targetCompanyEntityId: COMPANY_A },
    },
    {
      command: 'customers.company_links.delete',
      seed: (store: Store) => {
        const link = addLink(store, addType(store, 'parent_child'), COMPANY_A, COMPANY_B)
        return { row: link, input: { id: link.id } }
      },
      editByOther: (_store: Store, row: Row) => ({
        command: 'customers.company_links.update',
        input: { id: row.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A },
        kept: { sourceCompanyEntityId: COMPANY_B, deletedAt: null },
      }),
      redone: { deletedAt: expect.any(Date) },
    },
    {
      command: 'customers.company_link_types.update',
      seed: (store: Store) => {
        const type = addType(store, 'parent_child')
        return { row: type, input: { id: type.id, name: 'Franchising' } }
      },
      editByOther: (_store: Store, row: Row) => ({
        command: 'customers.company_link_types.update',
        input: { id: row.id, parentLabel: 'Brand owner' },
        kept: { name: 'Franchise', parentLabel: 'Brand owner' },
      }),
      redone: { name: 'Franchising', normalizedName: 'franchising' },
    },
    {
      command: 'customers.company_link_types.delete',
      seed: (store: Store) => {
        const type = addType(store, 'equal')
        return { row: type, input: { id: type.id } }
      },
      editByOther: (_store: Store, row: Row) => ({
        command: 'customers.company_link_types.update',
        input: { id: row.id, name: 'Ally' },
        kept: { name: 'Ally', deletedAt: null },
      }),
      redone: { deletedAt: expect.any(Date) },
    },
  ]

  it.each(cases)('repeats $command when nothing changed after its undo, and lets the redo be undone', async ({ command, seed, redone }) => {
    const store = makeStore()
    const { row, input } = seed(store)
    const original = { ...row }
    const { bus, first } = twoActors(store)
    const replay = await bus.execute(command, await runAndUndo(bus, command, input, first))
    expect(row).toMatchObject(redone)
    await bus.undo((replay.logEntry as unknown as LoggedEntry).undoToken, first)
    expect({ ...row, updatedAt: null }).toEqual({ ...original, updatedAt: null })
  })

  it.each(cases)('refuses to repeat $command over an edit another user made after the undo', async ({ command, seed, editByOther }) => {
    const store = makeStore()
    const { row, input } = seed(store)
    const { bus, first, second } = twoActors(store)
    const redo = await runAndUndo(bus, command, input, first)
    const edit = editByOther(store, row)
    await bus.execute(edit.command, { input: edit.input, ctx: second })
    const error = await captureError(bus.execute(command, redo))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(row).toMatchObject(edit.kept)
  })

  it('undoes a create, an update and a delete of one relationship one after another', async () => {
    const store = makeStore()
    const type = addType(store, 'parent_child')
    const { bus, first } = twoActors(store)
    const run = async (id: string, input: Record<string, unknown>) =>
      (await bus.execute(id, { input, ctx: first })) as unknown as { result: { linkId: string }; logEntry: LoggedEntry }
    const created = await run('customers.company_links.create', { ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B })
    const row = store.links.get(created.result.linkId)!
    const updated = await run('customers.company_links.update', { id: row.id, sourceCompanyId: COMPANY_B, targetCompanyId: COMPANY_A })
    const deleted = await run('customers.company_links.delete', { id: row.id })

    await bus.undo(deleted.logEntry.undoToken, first)
    expect(row).toMatchObject({ deletedAt: null, sourceCompanyEntityId: COMPANY_B })
    await bus.undo(updated.logEntry.undoToken, first)
    expect(row).toMatchObject({ deletedAt: null, sourceCompanyEntityId: COMPANY_A })
    await bus.undo(created.logEntry.undoToken, first)
    expect(row.deletedAt).toBeInstanceOf(Date)
  })

  it('undoes two edits and the create of one relationship type one after another', async () => {
    const store = makeStore()
    const { bus, first } = twoActors(store)
    const run = async (id: string, input: Record<string, unknown>) =>
      (await bus.execute(id, { input, ctx: first })) as unknown as { result: { linkTypeId: string }; logEntry: LoggedEntry }
    const created = await run('customers.company_link_types.create', { ...scope, name: 'Partner', dependencyType: 'equal' })
    const row = store.types.get(created.result.linkTypeId)!
    const renamed = await run('customers.company_link_types.update', { id: row.id, name: 'Alliance' })
    const renamedAgain = await run('customers.company_link_types.update', { id: row.id, name: 'Ally' })

    await bus.undo(renamedAgain.logEntry.undoToken, first)
    expect(row.name).toBe('Alliance')
    await bus.undo(renamed.logEntry.undoToken, first)
    expect(row.name).toBe('Partner')
    await bus.undo(created.logEntry.undoToken, first)
    expect(row.deletedAt).toBeInstanceOf(Date)
  })

  it('refuses to undo the create of a relationship another user removed, so it cannot come back through a redo', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const { bus, first, second } = twoActors(store)
    const created = (await bus.execute('customers.company_links.create', {
      input: { ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B },
      ctx: first,
    })) as unknown as { result: { linkId: string }; logEntry: LoggedEntry }
    const row = store.links.get(created.result.linkId)!
    await bus.execute('customers.company_links.delete', { input: { id: row.id }, ctx: second })
    const removedAt = row.deletedAt
    expect(removedAt).toBeInstanceOf(Date)
    const error = await captureError(bus.undo(created.logEntry.undoToken, first))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(row.deletedAt).toBe(removedAt)
  })

  it('refuses to undo the create of a relationship type another user renamed and deleted', async () => {
    const store = makeStore()
    const { bus, first, second } = twoActors(store)
    const created = (await bus.execute('customers.company_link_types.create', {
      input: { ...scope, name: 'Partner', dependencyType: 'equal' },
      ctx: first,
    })) as unknown as { result: { linkTypeId: string }; logEntry: LoggedEntry }
    const row = store.types.get(created.result.linkTypeId)!
    await bus.execute('customers.company_link_types.update', { input: { id: row.id, name: 'Ally' }, ctx: second })
    await bus.execute('customers.company_link_types.delete', { input: { id: row.id }, ctx: second })
    const error = await captureError(bus.undo(created.logEntry.undoToken, first))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(row).toMatchObject({ name: 'Ally', deletedAt: expect.any(Date) })
  })

  type Replayable = { result: Record<string, string>; logEntry: LoggedEntry }
  const runAs = async (bus: CommandBus, ctx: CommandRuntimeContext, id: string, input: Record<string, unknown>) =>
    (await bus.execute(id, { input, ctx })) as unknown as Replayable

  it('refuses to undo a create whose row is gone, so a redo cannot bring it back', async () => {
    const store = makeStore()
    const { bus, first } = twoActors(store)
    const type = await runAs(bus, first, 'customers.company_link_types.create', { ...scope, name: 'Partner', dependencyType: 'equal' })
    const link = await runAs(bus, first, 'customers.company_links.create', {
      ...scope,
      linkTypeId: type.result.linkTypeId,
      sourceCompanyId: COMPANY_A,
      targetCompanyId: COMPANY_B,
    })
    store.links.clear()
    expect(await captureError(bus.undo(link.logEntry.undoToken, first))).toMatchObject({ status: 404, body: { code: 'company_link_not_found' } })
    store.types.clear()
    expect(await captureError(bus.undo(type.logEntry.undoToken, first))).toMatchObject({ status: 404, body: { code: 'company_link_type_not_found' } })
  })

  it('refuses to repeat the delete of a type another user started to use after the undo', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const { bus, first, second } = twoActors(store)
    const redo = await runAndUndo(bus, 'customers.company_link_types.delete', { id: type.id }, first)
    await runAs(bus, second, 'customers.company_links.create', { ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B })
    const error = await captureError(bus.execute('customers.company_link_types.delete', redo))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_type_in_use', count: 1 } })
    expect(type.deletedAt).toBeNull()
  })

  const toDirectional = { dependencyType: 'parent_child', parentLabel: 'Franchisor', childLabel: 'Franchisee' }

  it('refuses to undo or repeat a dependency change once another user added a relationship of the type', async () => {
    const link = { sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }
    const undoStore = makeStore()
    const changed = addType(undoStore, 'equal')
    const undoActors = twoActors(undoStore)
    const update = await runAs(undoActors.bus, undoActors.first, 'customers.company_link_types.update', { id: changed.id, ...toDirectional })
    await runAs(undoActors.bus, undoActors.second, 'customers.company_links.create', { ...scope, linkTypeId: changed.id, ...link })
    const undoError = await captureError(undoActors.bus.undo(update.logEntry.undoToken, undoActors.first))
    expect(undoError).toMatchObject({ status: 409, body: { code: 'company_link_type_dependency_type_locked' } })
    expect(changed.dependencyType).toBe('parent_child')

    const redoStore = makeStore()
    const restored = addType(redoStore, 'equal')
    const redoActors = twoActors(redoStore)
    const redo = await runAndUndo(redoActors.bus, 'customers.company_link_types.update', { id: restored.id, ...toDirectional }, redoActors.first)
    await runAs(redoActors.bus, redoActors.second, 'customers.company_links.create', { ...scope, linkTypeId: restored.id, ...link })
    const redoError = await captureError(redoActors.bus.execute('customers.company_link_types.update', redo))
    expect(redoError).toMatchObject({ status: 409, body: { code: 'company_link_type_dependency_type_locked' } })
    expect(restored.dependencyType).toBe('equal')
  })

  it('refuses to undo the delete of a type that was removed again since', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const { bus, first } = twoActors(store)
    const { logEntry } = await runAs(bus, first, 'customers.company_link_types.delete', { id: type.id })
    const removedAgainAt = new Date(type.deletedAt!.getTime() + 1000)
    type.deletedAt = removedAgainAt
    const error = await captureError(bus.undo(logEntry.undoToken, first))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(type.deletedAt).toBe(removedAgainAt)
  })

  it('refuses to restore a relationship under a type whose dependency changed meanwhile', async () => {
    const pair = { sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }
    const conflict = { status: 409, body: { code: 'company_link_replay_conflict' } }

    const createStore = makeStore()
    const createdType = addType(createStore, 'equal')
    const createActors = twoActors(createStore)
    const redoCreate = await runAndUndo(createActors.bus, 'customers.company_links.create', { ...scope, linkTypeId: createdType.id, ...pair }, createActors.first)
    await runAs(createActors.bus, createActors.second, 'customers.company_link_types.update', { id: createdType.id, ...toDirectional })
    expect(await captureError(createActors.bus.execute('customers.company_links.create', redoCreate))).toMatchObject(conflict)
    expect(Array.from(createStore.links.values()).filter((row) => !row.deletedAt)).toHaveLength(0)

    const moveStore = makeStore()
    const oldType = addType(moveStore, 'equal')
    const newType = addType(moveStore, 'equal', { name: 'Supplier', normalizedName: 'supplier' })
    const link = addLink(moveStore, oldType, COMPANY_A, COMPANY_B)
    const { bus, first, second } = twoActors(moveStore)
    const move = { id: link.id, linkTypeId: newType.id }
    const moved = await runAs(bus, first, 'customers.company_links.update', move)
    const reshape = await runAs(bus, second, 'customers.company_link_types.update', { id: oldType.id, ...toDirectional })
    expect(await captureError(bus.undo(moved.logEntry.undoToken, first))).toMatchObject(conflict)
    expect(link.linkTypeId).toBe(newType.id)
    await bus.undo(reshape.logEntry.undoToken, second)
    await bus.undo(moved.logEntry.undoToken, first)
    expect(link.linkTypeId).toBe(oldType.id)
    await runAs(bus, second, 'customers.company_link_types.update', { id: newType.id, ...toDirectional })
    const redoMove = { input: move, ctx: first, redoLogEntry: moved.logEntry }
    expect(await captureError(bus.execute('customers.company_links.update', redoMove))).toMatchObject(conflict)
    expect(link).toMatchObject({ linkTypeId: oldType.id, dependencyType: 'equal' })
  })

  it('refuses to restore a removed relationship once a company has reached the limit', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const { bus, first } = twoActors(store)
    const { logEntry } = await runAs(bus, first, 'customers.company_links.delete', { id: link.id })
    store.activeLinksPerCompany = MAX_COMPANY_LINKS
    const error = await captureError(bus.undo(logEntry.undoToken, first))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_cardinality_limit' } })
    expect(link.deletedAt).toBeInstanceOf(Date)
  })

  const createCases = [
    {
      command: 'customers.company_links.create',
      seed: (store: Store) => ({
        input: { ...scope, linkTypeId: addType(store, 'equal').id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B },
        rows: store.links,
      }),
    },
    {
      command: 'customers.company_link_types.create',
      seed: (store: Store) => ({ input: { ...scope, name: 'Partner', dependencyType: 'equal' }, rows: store.types }),
    },
  ]

  it.each(createCases)('refuses to undo or repeat $command from another organization', async ({ command, seed }) => {
    const store = makeStore()
    const { input, rows } = seed(store)
    const handler = [createLink, createType].find((candidate) => candidate.id === command)!
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(handler as CommandHandler<unknown, unknown>, input, ctx)
    const [row] = Array.from(rows.values())
    const strangerCtx = {
      ...ctx,
      auth: { sub: 'user-2', tenantId: TENANT_ID, orgId: OTHER_ORG_ID },
      selectedOrganizationId: OTHER_ORG_ID,
    } as unknown as CommandRuntimeContext
    expect((await captureError(handler.undo!({ logEntry, ctx: strangerCtx } as never))).status).toBe(403)
    expect(row.deletedAt).toBeNull()
    await handler.undo!({ logEntry, ctx } as never)
    expect((await captureError(handler.redo!({ logEntry, ctx: strangerCtx } as never))).status).toBe(403)
    expect(row.deletedAt).toBeInstanceOf(Date)
  })

  it.each(cases)('refuses to undo or repeat $command from another organization or tenant', async ({ command, seed }) => {
    const handler = [updateLink, deleteLink, updateType, deleteType].find((candidate) => candidate.id === command)!
    const strangers = [
      { auth: { sub: 'user-2', tenantId: TENANT_ID, orgId: OTHER_ORG_ID }, selectedOrganizationId: OTHER_ORG_ID },
      { auth: { sub: 'user-3', tenantId: randomUUID(), orgId: ORG_ID }, selectedOrganizationId: ORG_ID },
    ]
    for (const stranger of strangers) {
      const store = makeStore()
      const { row, input } = seed(store)
      const ctx = makeCtx(store)
      const { logEntry } = await runWithLog(handler, input, ctx)
      const strangerCtx = { ...ctx, ...stranger } as unknown as CommandRuntimeContext
      const afterExecute = { ...row }
      expect((await captureError(handler.undo!({ logEntry, ctx: strangerCtx } as never))).status).toBe(403)
      expect(row).toEqual(afterExecute)
      await handler.undo!({ logEntry, ctx } as never)
      const afterUndo = { ...row }
      expect((await captureError(handler.redo!({ logEntry, ctx: strangerCtx } as never))).status).toBe(403)
      expect(row).toEqual(afterUndo)
    }
  })

  it('answers 404 when another user deleted the relationship after the undo', async () => {
    const store = makeStore()
    const { row, input } = cases[0].seed(store)
    const { bus, first, second } = twoActors(store)
    const redo = await runAndUndo(bus, cases[0].command, input, first)
    await bus.execute('customers.company_links.delete', { input: { id: row.id }, ctx: second })
    const error = await captureError(bus.execute(cases[0].command, redo))
    expect(error).toMatchObject({ status: 404, body: { code: 'company_link_not_found' } })
  })

  it('re-runs the invariants before repeating an update', async () => {
    const store = makeStore()
    const { row, input } = cases[0].seed(store)
    const { bus, first } = twoActors(store)
    const redo = await runAndUndo(bus, cases[0].command, input, first)
    store.cycle = true
    const error = await captureError(bus.execute(cases[0].command, redo))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_cycle' } })
    expect(row.sourceCompanyEntityId).toBe(COMPANY_A)
  })
})

describe('the displayed relationship type version', () => {
  const versionOf = (type: Row) => type.updatedAt.toISOString()

  it('creates the relationship when the type is still the one the user saw', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    await createLink.execute({ ...scope, linkTypeId: type.id, linkTypeUpdatedAt: versionOf(type), sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }, makeCtx(store))
    expect(store.links.size).toBe(1)
  })

  it('stores nothing when a peer type became directional before the create', async () => {
    const store = makeStore()
    const type = addType(store, 'equal')
    const displayed = versionOf(type)
    await updateType.execute({ id: type.id, dependencyType: 'parent_child', parentLabel: 'Franchisor', childLabel: 'Franchisee' }, makeCtx(store))
    const error = await captureError(
      createLink.execute({ ...scope, linkTypeId: type.id, linkTypeUpdatedAt: displayed, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }, makeCtx(store)),
    )
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_type_changed' } })
    expect(store.links.size).toBe(0)
  })

  it('keeps the relationship when the chosen type changed before the update', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const next = addType(store, 'parent_child')
    const displayed = versionOf(next)
    await updateType.execute({ id: next.id, parentLabel: 'Franchisee', childLabel: 'Franchisor' }, makeCtx(store))
    const error = await captureError(
      updateLink.execute({ id: link.id, linkTypeId: next.id, linkTypeUpdatedAt: displayed, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_B }, makeCtx(store)),
    )
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_type_changed' } })
    expect(link.dependencyType).toBe('equal')
  })
})
