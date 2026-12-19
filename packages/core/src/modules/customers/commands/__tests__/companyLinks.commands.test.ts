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
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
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

const ORG_ID = '11111111-1111-4111-8111-111111111111'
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
  countOverride?: (ctor: unknown, where: Where) => number | undefined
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
      const table = tableFor(store, ctor)
      if (!table) return null
      return Array.from(table.values()).find((row) => matches(row, where)) ?? null
    }),
    find: jest.fn(async (ctor: unknown, where: Where) => {
      const table = tableFor(store, ctor)
      return table ? Array.from(table.values()).filter((row) => matches(row, where)) : []
    }),
    count: jest.fn(async (ctor: unknown, where: Where) => {
      const override = store.countOverride?.(ctor, where)
      if (override !== undefined) return override
      const table = tableFor(store, ctor)
      return table ? Array.from(table.values()).filter((row) => matches(row, where)).length : 0
    }),
    execute: jest.fn(async () => [{ reaches_child: store.cycle, max_depth: store.cycle ? 1 : 0 }]),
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
    type.updatedAt = new Date(type.updatedAt.getTime() + 1000)
    const error = await captureError(updateType.undo!({ logEntry: second.logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(type.name).toBe('Alliance')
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
    store.countOverride = (ctor, where) => (ctor === CustomerCompanyLink && '$or' in where ? MAX_COMPANY_LINKS : undefined)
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

    store.countOverride = (ctor, where) => (ctor === CustomerCompanyLink && '$or' in where ? MAX_COMPANY_LINKS : undefined)
    const redoError = await captureError(createLink.redo!({ logEntry, ctx } as never))
    expect(redoError.body.code).toBe('company_link_cardinality_limit')
    expect(row.deletedAt).toBeInstanceOf(Date)
    store.countOverride = undefined
    await createLink.redo!({ logEntry, ctx } as never)
    expect(row.deletedAt).toBeNull()

    const second = await runWithLog(createLink, { ...scope, linkTypeId: type.id, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_C }, ctx)
    const secondRow = store.links.get(second.result.linkId)!
    secondRow.updatedAt = new Date(secondRow.updatedAt.getTime() + 1000)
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
    link.updatedAt = new Date(link.updatedAt.getTime() + 1000)
    const error = await captureError(updateLink.undo!({ logEntry: second.logEntry, ctx } as never))
    expect(error).toMatchObject({ status: 409, body: { code: 'company_link_replay_conflict' } })
    expect(link).toMatchObject({ sourceCompanyEntityId: COMPANY_B, targetCompanyEntityId: COMPANY_A })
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

  it('refuses the undo when the deleted row changed since the action', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const { logEntry } = await runWithLog(deleteLink, { id: link.id }, ctx)
    link.updatedAt = new Date(link.updatedAt.getTime() + 1000)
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

  it('locks the companies before the relationship row when restoring, as a company delete does', async () => {
    const store = makeStore()
    const link = addLink(store, addType(store, 'equal'), COMPANY_A, COMPANY_B)
    const ctx = makeCtx(store)
    const lockedEntities = () => {
      const em = ctx.container.resolve('em') as { findOne: jest.Mock }
      return em.findOne.mock.calls
        .filter((call) => (call[2] as { lockMode?: unknown } | undefined)?.lockMode !== undefined)
        .map((call) => call[0])
        .filter((ctor) => ctor === CustomerEntity || ctor === CustomerCompanyLink)
    }
    const removed = await runWithLog(deleteLink, { id: link.id }, ctx)
    ;(ctx.container.resolve('em') as { findOne: jest.Mock }).findOne.mockClear()
    await deleteLink.undo!({ logEntry: removed.logEntry, ctx } as never)
    expect(link.deletedAt).toBeNull()
    expect(lockedEntities().slice(0, 3)).toEqual([CustomerEntity, CustomerEntity, CustomerCompanyLink])

    const created = await runWithLog(createLink, { ...scope, linkTypeId: link.linkTypeId as string, sourceCompanyId: COMPANY_A, targetCompanyId: COMPANY_C }, ctx)
    await createLink.undo!({ logEntry: created.logEntry, ctx } as never)
    ;(ctx.container.resolve('em') as { findOne: jest.Mock }).findOne.mockClear()
    await createLink.redo!({ logEntry: created.logEntry, ctx } as never)
    expect(store.links.get(created.result.linkId)!.deletedAt).toBeNull()
    expect(lockedEntities().slice(0, 3)).toEqual([CustomerEntity, CustomerEntity, CustomerCompanyLink])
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
