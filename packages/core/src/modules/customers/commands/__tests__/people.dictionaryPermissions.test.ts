jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const ensureDictionaryEntry = jest.fn(async () => null)

jest.mock('../shared', () => {
  const actual = jest.requireActual('../shared')
  return {
    ...actual,
    ensureDictionaryEntry: (...args: unknown[]) => ensureDictionaryEntry(...args),
    invalidateDictionaryKindCaches: jest.fn(async () => undefined),
  }
})

import { asValue, createContainer } from 'awilix'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import '../people'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const id = '33333333-3333-4333-8333-333333333333'
const profileId = '44444444-4444-4444-8444-444444444444'
const actorId = '55555555-5555-4555-8555-555555555555'
const create = commandRegistry.get('customers.people.create')!
const update = commandRegistry.get('customers.people.update')!

function makeFixture(canManageSettings: boolean) {
  const rows = new Map<unknown, object>([[Organization, { id: organizationId }]])
  const em = {
    fork: () => em,
    find: async () => [],
    findOne: async (entity: unknown) => rows.get(entity) ?? null,
    count: async () => 0,
    create: (entity: new () => object, data: object) =>
      Object.assign(new entity(), { id: entity === CustomerEntity ? id : profileId }, data),
    persist: (record: object) => rows.set(record.constructor, record),
    remove: (record: object) => rows.delete(record.constructor),
    nativeDelete: async () => 0,
    begin: jest.fn(),
    commit: jest.fn(),
    rollback: jest.fn(),
    flush: jest.fn(),
  }
  const userHasAllFeatures = jest.fn(async (_actor: string, features: string[]) => (
    canManageSettings && features.includes('customers.settings.manage')
  ))
  const ctx: CommandRuntimeContext = {
    container: createContainer().register({
      em: asValue(em),
      dataEngine: asValue({ markOrmEntityChange: jest.fn(), setCustomFields: jest.fn() }),
      eventBus: asValue({ emitEvent: async () => undefined }),
      rbacService: asValue({ userHasAllFeatures }),
    }),
    auth: { sub: actorId, tenantId, orgId: organizationId },
    selectedOrganizationId: organizationId,
    organizationScope: null,
    organizationIds: null,
  }

  async function run(handler: CommandHandler, input: unknown) {
    return handler.execute(input, ctx)
  }

  return { ctx, rows, run, userHasAllFeatures }
}

describe('people dictionary auto-create permissions', () => {
  beforeEach(() => {
    ensureDictionaryEntry.mockClear()
  })

  it('stores job title, status, and source without creating dictionary entries when the caller lacks customers.settings.manage', async () => {
    const { rows, run, userHasAllFeatures } = makeFixture(false)
    await run(create, {
      tenantId,
      organizationId,
      firstName: 'Alex',
      lastName: 'Lee',
      jobTitle: 'Buyer',
      status: 'Active',
      source: 'Referral',
    })

    expect(userHasAllFeatures).toHaveBeenCalledWith(actorId, ['customers.settings.manage'], { tenantId, organizationId })
    expect(ensureDictionaryEntry).not.toHaveBeenCalled()
    expect(rows.get(CustomerPersonProfile)).toMatchObject({ jobTitle: 'Buyer' })
    expect(rows.get(CustomerEntity)).toMatchObject({ status: 'Active', source: 'Referral' })
  })

  it('creates dictionary entries on person create when the caller has customers.settings.manage', async () => {
    const { run } = makeFixture(true)
    await run(create, {
      tenantId,
      organizationId,
      firstName: 'Alex',
      lastName: 'Lee',
      jobTitle: 'Buyer',
      status: 'Active',
      source: 'Referral',
    })

    expect(ensureDictionaryEntry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'job_title', value: 'Buyer' }), expect.anything())
    expect(ensureDictionaryEntry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'status', value: 'Active' }), expect.anything())
    expect(ensureDictionaryEntry).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ kind: 'source', value: 'Referral' }), expect.anything())
  })

  it('does not create dictionary entries on person update without customers.settings.manage', async () => {
    const allowed = makeFixture(true)
    await allowed.run(create, {
      tenantId,
      organizationId,
      firstName: 'Alex',
      lastName: 'Lee',
    })
    ensureDictionaryEntry.mockClear()

    const denied = makeFixture(false)
    denied.rows.set(CustomerEntity, allowed.rows.get(CustomerEntity)!)
    denied.rows.set(CustomerPersonProfile, allowed.rows.get(CustomerPersonProfile)!)
    await denied.run(update, {
      id,
      tenantId,
      organizationId,
      jobTitle: 'Director',
      status: 'Lead',
      source: 'Event',
    })

    expect(ensureDictionaryEntry).not.toHaveBeenCalled()
    expect(denied.rows.get(CustomerPersonProfile)).toMatchObject({ jobTitle: 'Director' })
  })

  it('skips the settings permission check when no dictionary fields are supplied', async () => {
    const { run, userHasAllFeatures } = makeFixture(false)
    await run(create, {
      tenantId,
      organizationId,
      firstName: 'Plain',
      lastName: 'User',
    })

    expect(userHasAllFeatures).not.toHaveBeenCalled()
    expect(ensureDictionaryEntry).not.toHaveBeenCalled()
  })
})
