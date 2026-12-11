import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import type { StartedTestContainer } from 'testcontainers'
import type { AttachmentAccessInput } from '@open-mercato/core/modules/attachments'
import { getAttachmentAccessRegistry, registerAttachmentAccessResolvers } from '@open-mercato/core/modules/attachments/lib/access-registry'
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
    it.each(ownerStates)('resolves a %s owner', async (state) => {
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
        const input: AttachmentAccessInput = {
          action: 'read',
          attachment: {
            ...scope, id: randomUUID(), entityId, recordId, partitionCode: partition.code,
            fileName: 'synthetic.txt', mimeType: 'text/plain',
          },
          partition,
          targets: [{ entityId, recordId, origin: 'primary' }],
          subject: {
            ...scope,
            auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
            userFeatures: [feature],
            isSuperAdmin: false,
          },
          container: createContainer().register('em', asValue(em)),
          cache: new Map(),
          signal: new AbortController().signal,
        }

        await expect(resolver.resolve(input)).resolves.toEqual(state === 'active'
          ? { ok: true }
          : { ok: false, status: 404, reason: 'customer_record_not_found' })
      } finally {
        await em.rollback()
      }
    })
  })
})
