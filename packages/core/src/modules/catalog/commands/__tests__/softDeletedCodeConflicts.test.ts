export {}

const registerCommand = jest.fn()

jest.mock('@open-mercato/shared/lib/commands', () => ({
  registerCommand,
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn().mockResolvedValue({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: { findOne: (...args: unknown[]) => unknown }, entity: unknown, where: unknown) =>
    em.findOne(entity, where),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

const ORG = '22222222-2222-4222-8222-222222222222'
const TENANT = '33333333-3333-4333-8333-333333333333'
const LIVE_ID = '44444444-4444-4444-8444-444444444444'
const DELETED_ID = '55555555-5555-4555-8555-555555555555'

type Row = Record<string, unknown>
type Command = { execute: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown> }

function loadCommand(file: string, id: string): Command {
  let command: unknown
  jest.isolateModules(() => {
    require(file)
    command = registerCommand.mock.calls.find(([cmd]) => cmd.id === id)?.[0]
  })
  if (!command) throw new Error(`command ${id} not registered`)
  return command as Command
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, expected]) => {
    const actual = row[key] ?? null
    if (expected && typeof expected === 'object' && '$ne' in expected) {
      return actual !== (expected as { $ne: unknown }).$ne
    }
    return actual === expected
  })
}

function buildEm(rows: Row[]) {
  const em: Record<string, unknown> = {
    execute: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn(async (_entity: unknown, where: Row) => rows.find((row) => matches(row, where)) ?? null),
    find: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn((_entity: unknown, payload: Row) => ({ id: '11111111-1111-4111-8111-111111111111', ...payload })),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    begin: jest.fn().mockResolvedValue(undefined),
    commit: jest.fn().mockResolvedValue(undefined),
    rollback: jest.fn().mockResolvedValue(undefined),
  }
  em.fork = jest.fn().mockReturnValue(em)
  return em
}

function buildCtx(em: Record<string, unknown>) {
  const dataEngine = { markOrmEntityChange: jest.fn(), setCustomFields: jest.fn() }
  return {
    container: {
      resolve: jest.fn((token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return dataEngine
        return undefined
      }),
    },
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

async function expectFieldConflict(promise: Promise<unknown>, field: string, messagePart: string) {
  const error = await promise.then(
    () => {
      throw new Error('expected command to reject')
    },
    (err: unknown) => err as { status?: number; body?: Record<string, unknown> },
  )
  expect(error.status).toBe(400)
  expect(String(error.body?.error)).toContain(messagePart)
  expect(error.body?.fieldErrors).toEqual({ [field]: error.body?.error })
}

describe('catalog create/update commands with soft-deleted slug or code holders', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.resetModules()
  })

  it('rejects a category create whose slug is held by a deleted category', async () => {
    const command = loadCommand('../categories', 'catalog.categories.create')
    const em = buildEm([
      { id: DELETED_ID, organizationId: ORG, tenantId: TENANT, slug: 'test-cat', deletedAt: new Date() },
    ])
    await expectFieldConflict(
      command.execute({ organizationId: ORG, tenantId: TENANT, name: 'Test category', slug: 'test-cat' }, buildCtx(em)),
      'slug',
      'deleted category',
    )
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('rejects a category slug change to a slug held by a deleted category', async () => {
    const command = loadCommand('../categories', 'catalog.categories.update')
    const em = buildEm([
      { id: LIVE_ID, organizationId: ORG, tenantId: TENANT, slug: 'live-cat', deletedAt: null, descendantIds: [] },
      { id: DELETED_ID, organizationId: ORG, tenantId: TENANT, slug: 'test-cat', deletedAt: new Date() },
    ])
    await expectFieldConflict(
      command.execute({ id: LIVE_ID, slug: 'test-cat' }, buildCtx(em)),
      'slug',
      'deleted category',
    )
  })

  it('rejects a price kind create whose code is held by a deleted price kind', async () => {
    const command = loadCommand('../priceKinds', 'catalog.priceKinds.create')
    const em = buildEm([{ id: DELETED_ID, tenantId: TENANT, code: 'test-kind', deletedAt: new Date() }])
    await expectFieldConflict(
      command.execute({ tenantId: TENANT, organizationId: ORG, code: 'test-kind', title: 'Test kind' }, buildCtx(em)),
      'code',
      'deleted price kind',
    )
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('rejects a price kind code change to a code held by a deleted price kind', async () => {
    const command = loadCommand('../priceKinds', 'catalog.priceKinds.update')
    const em = buildEm([
      { id: LIVE_ID, tenantId: TENANT, code: 'live-kind', title: 'Live', deletedAt: null },
      { id: DELETED_ID, tenantId: TENANT, code: 'test-kind', deletedAt: new Date() },
    ])
    await expectFieldConflict(
      command.execute({ id: LIVE_ID, code: 'test-kind' }, buildCtx(em)),
      'code',
      'deleted price kind',
    )
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('rejects an option schema create whose code is held by a deleted option schema', async () => {
    const command = loadCommand('../optionSchemas', 'catalog.optionSchemas.create')
    const em = buildEm([
      { id: DELETED_ID, organizationId: ORG, tenantId: TENANT, code: 'test-schema', deletedAt: new Date() },
    ])
    await expectFieldConflict(
      command.execute(
        { organizationId: ORG, tenantId: TENANT, name: 'Test schema', code: 'test-schema', schema: { options: [] } },
        buildCtx(em),
      ),
      'code',
      'deleted option schema',
    )
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('rejects an option schema create whose code is held by a live option schema', async () => {
    const command = loadCommand('../optionSchemas', 'catalog.optionSchemas.create')
    const em = buildEm([
      { id: LIVE_ID, organizationId: ORG, tenantId: TENANT, code: 'test-schema', deletedAt: null },
    ])
    await expectFieldConflict(
      command.execute(
        { organizationId: ORG, tenantId: TENANT, name: 'Test schema', code: 'test-schema', schema: { options: [] } },
        buildCtx(em),
      ),
      'code',
      'already exists',
    )
    expect(em.persist).not.toHaveBeenCalled()
  })

  it('rejects an option schema code change to a code held by a deleted option schema', async () => {
    const command = loadCommand('../optionSchemas', 'catalog.optionSchemas.update')
    const em = buildEm([
      { id: LIVE_ID, organizationId: ORG, tenantId: TENANT, code: 'live-schema', name: 'Live', deletedAt: null },
      { id: DELETED_ID, organizationId: ORG, tenantId: TENANT, code: 'test-schema', deletedAt: new Date() },
    ])
    await expectFieldConflict(
      command.execute({ id: LIVE_ID, code: 'test-schema' }, buildCtx(em)),
      'code',
      'deleted option schema',
    )
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('still creates an option schema when its code is free', async () => {
    const command = loadCommand('../optionSchemas', 'catalog.optionSchemas.create')
    const em = buildEm([
      { id: DELETED_ID, organizationId: ORG, tenantId: TENANT, code: 'other-schema', deletedAt: new Date() },
    ])
    await command.execute(
      { organizationId: ORG, tenantId: TENANT, name: 'Test schema', code: 'test-schema', schema: { options: [] } },
      buildCtx(em),
    )
    expect(em.persist).toHaveBeenCalledTimes(1)
  })
})
