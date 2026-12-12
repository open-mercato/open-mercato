import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import { getAttachmentAccessRegistry, registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
import { createAttachmentAccessContext, evaluateAttachmentAccess } from '@open-mercato/core/modules/attachments/lib/access-runner'
import { attachmentAccessResolvers, protectedAttachmentTargets } from '../attachment-access'
import * as customerEntities from '../entities'
import { CustomerDeal, CustomerEntity } from '../entities'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const ownerKinds = [
  { kind: 'person', resolverId: 'customers.contact-attachments', feature: 'customers.people.view' },
  { kind: 'company', resolverId: 'customers.contact-attachments', feature: 'customers.companies.view' },
  { kind: 'deal', resolverId: 'customers.deal-attachments', feature: 'customers.deals.view' },
] as const

const ownerStates = ['active', 'different tenant', 'different organization', 'missing', 'soft-deleted'] as const

describeWithPostgres('Customers attachment owner resolution in PostgreSQL', () => {
  let postgres: StartedTestContainer | undefined
  let orm: MikroORM<PostgreSqlDriver>

  beforeAll(async () => {
    registerAttachmentAccessResolvers([{
      moduleId: 'customers',
      resolvers: attachmentAccessResolvers,
      protectedTargets: protectedAttachmentTargets,
    }])

    const { GenericContainer, Wait } = await import('testcontainers')
    const password = randomUUID()
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({ POSTGRES_DB: 'customer_owners', POSTGRES_USER: 'customer_owners', POSTGRES_PASSWORD: password })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: 'customer_owners',
      user: 'customer_owners',
      password,
      entities: Object.values(customerEntities),
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    registerAttachmentAccessResolvers([])
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  }, 30_000)

  describe.each(ownerKinds)('$kind owner', ({ kind, resolverId, feature }) => {
    const cases = (['primary', 'assignment'] as const).flatMap((origin) =>
      ownerStates.map((state) => ({ origin, state })),
    )

    it.each(cases)('resolves a $state owner through the $origin link', async ({ origin, state }) => {
      const resolver = getAttachmentAccessRegistry().resolvers.find((entry) => entry.id === resolverId)
      if (!resolver?.targetEntity) throw new Error(`[internal] Missing owner resolver ${resolverId}`)

      const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
      const recordId = randomUUID()
      const em = orm.em.fork()
      await em.begin()
      try {
        if (state !== 'missing') {
          const owner = {
            id: recordId,
            tenantId: state === 'different tenant' ? randomUUID() : scope.tenantId,
            organizationId: state === 'different organization' ? randomUUID() : scope.organizationId,
            deletedAt: state === 'soft-deleted' ? new Date() : null,
          }
          if (kind === 'deal') {
            em.create(CustomerDeal, { ...owner, title: 'Synthetic deal owner' })
          } else {
            em.create(CustomerEntity, { ...owner, kind, displayName: 'Synthetic contact owner' })
          }
          await em.flush()
          em.clear()
        }

        const entityId = resolver.targetEntity
        const partition = { code: 'privateAttachments', isPublic: false }
        const container = createContainer().register({
          em: asValue(em),
          rbacService: asValue({
            loadAcl: async () => ({ isSuperAdmin: false, organizations: [scope.organizationId] }),
            getEffectiveFeatures: async () => [feature],
          }),
        })

        await expect(evaluateAttachmentAccess({
          action: 'read',
          auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
          attachment: {
            ...scope,
            id: randomUUID(),
            entityId: origin === 'primary' ? entityId : '',
            recordId: origin === 'primary' ? recordId : '',
            partitionCode: partition.code,
            fileName: 'synthetic.txt',
            mimeType: 'text/plain',
            storageMetadata: origin === 'assignment' ? { assignments: [{ type: entityId, id: recordId }] } : undefined,
          },
          partition,
          context: createAttachmentAccessContext(container),
          em,
        })).resolves.toEqual(state === 'active'
          ? { ok: true, protected: true }
          : { ok: false, status: 404, reason: 'customer_record_not_found', protected: true })
      } finally {
        await em.rollback()
      }
    })
  })
})
