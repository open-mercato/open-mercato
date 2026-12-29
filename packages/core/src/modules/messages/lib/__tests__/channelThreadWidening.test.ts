import { asFunction, asValue, createContainer } from 'awilix'
import { DummyDriver, expressionBuilder, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { resolveChannelInboxPredicate } from '../channelThreadWidening'
import type { MessagesParticipantScopeDatabase } from '../participantScope'

const SCOPE = {
  userId: 'operator-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

function makeContainer(options: {
  granted?: boolean
  build?: () => unknown
  rbacMissing?: boolean
}) {
  const rbac = options.rbacMissing
    ? null
    : { userHasAllFeatures: jest.fn(async () => options.granted ?? true) }
  const container = createContainer().register('rbacService', asValue(rbac))
  if (options.build !== undefined) {
    container.register('communicationChannelsBuildChannelInboxPredicate', asValue(options.build))
  }
  return container
}

describe('resolveChannelInboxPredicate (#6106)', () => {
  it('binds the caller scope and actor into the hub predicate when the caller holds messages.view', async () => {
    const build = jest.fn(() => sql`true`)
    const container = makeContainer({ build })

    const predicate = await resolveChannelInboxPredicate(container, SCOPE)

    expect(predicate).toEqual(expect.any(Function))
    expect(container.cradle.rbacService?.userHasAllFeatures).toHaveBeenCalledWith('operator-1', ['messages.view'], {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    // The hub is only consulted when the predicate is embedded in a query.
    expect(build).not.toHaveBeenCalled()
    const eb: Parameters<NonNullable<typeof predicate>>[0] = expressionBuilder()
    predicate!(eb)
    expect(build).toHaveBeenCalledWith(eb, { tenantId: 'tenant-1', organizationId: 'org-1' }, { userId: 'operator-1' })
  })

  it('returns an embeddable SQL fragment', async () => {
    const db = new Kysely<MessagesParticipantScopeDatabase>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (instance) => new PostgresIntrospector(instance),
      },
    })
    const predicate = await resolveChannelInboxPredicate(makeContainer({ build: () => sql`hub_predicate(m.id)` }), SCOPE)

    const compiled = db
      .selectFrom('messages as m')
      .select('m.id')
      .where(predicate!)
      .compile()

    expect(compiled.sql).toContain('hub_predicate(m.id)')
  })

  it('widens nothing without messages.view, and never reaches the hub', async () => {
    const build = jest.fn(() => sql`true`)
    const container = makeContainer({ granted: false, build })
    const resolveSpy = jest.spyOn(container, 'resolve')

    await expect(resolveChannelInboxPredicate(container, SCOPE)).resolves.toBeNull()
    expect(resolveSpy.mock.calls.map(([name]) => name)).not.toContain('communicationChannelsBuildChannelInboxPredicate')
  })

  it('widens nothing when RBAC is unavailable', async () => {
    await expect(
      resolveChannelInboxPredicate(makeContainer({ rbacMissing: true, build: () => sql`true` }), SCOPE),
    ).resolves.toBeNull()
  })

  it('widens nothing when the channels hub is not installed', async () => {
    await expect(resolveChannelInboxPredicate(makeContainer({}), SCOPE)).resolves.toBeNull()
  })

  it('propagates errors constructing the registered hub service', async () => {
    const failure = new Error('hub initialization failed')
    const container = makeContainer({}).register('communicationChannelsBuildChannelInboxPredicate', asFunction(() => {
      throw failure
    }))

    await expect(resolveChannelInboxPredicate(container, SCOPE)).rejects.toBe(failure)
  })

  it.each([null, {}])('widens nothing when the hub service is not callable (%p)', async (service) => {
    const container = makeContainer({}).register('communicationChannelsBuildChannelInboxPredicate', asValue(service))

    await expect(resolveChannelInboxPredicate(container, SCOPE)).resolves.toBeNull()
  })
})
