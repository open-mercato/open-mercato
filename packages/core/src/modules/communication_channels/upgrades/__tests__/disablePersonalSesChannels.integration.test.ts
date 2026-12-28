import { randomUUID } from 'node:crypto'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver, type EntityManager } from '@mikro-orm/postgresql'
import type { UpgradeActionContext } from '@open-mercato/shared/modules/upgrade-actions'
import type { StartedTestContainer } from 'testcontainers'
import { CommunicationChannel } from '../../data/entities'
import { upgradeActions } from '../../upgrades'
import { DISABLED_PERSONAL_SES_CHANNEL_ERROR } from '../0.12.0-disable-personal-ses-channels'

const describeWithPostgres = process.env.OM_PG_INTEGRATION === '1' ? describe : describe.skip

const DATABASE_NAME = 'disable_personal_ses_test'
const DATABASE_USER = 'disable_personal_ses'
const DATABASE_PASSWORD = 'disable_personal_ses'

type TestOrm = MikroORM<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>

describeWithPostgres('0.12.0-disable-personal-ses-channels upgrade action on real PostgreSQL', () => {
  let postgres: StartedTestContainer | null = null
  let orm: TestOrm | null = null

  function requestEm(): EntityManager {
    if (!orm) throw new Error('[internal] ORM is not running')
    return orm.em.fork({ clear: true, useContext: true })
  }

  beforeAll(async () => {
    const { GenericContainer, Wait } = await import('testcontainers')
    postgres = await new GenericContainer('postgres:16')
      .withEnvironment({
        POSTGRES_DB: DATABASE_NAME,
        POSTGRES_USER: DATABASE_USER,
        POSTGRES_PASSWORD: DATABASE_PASSWORD,
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start()
    orm = await MikroORM.init<PostgreSqlDriver, EntityManager<PostgreSqlDriver>>({
      driver: PostgreSqlDriver,
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      dbName: DATABASE_NAME,
      user: DATABASE_USER,
      password: DATABASE_PASSWORD,
      entities: [CommunicationChannel],
      debug: false,
      pool: { min: 0, max: 4 },
    })
    await orm.schema.create()
  }, 120_000)

  afterAll(async () => {
    try {
      await orm?.close(true)
    } finally {
      await postgres?.stop()
    }
  })

  it('disables only non-deleted personal SES channels in the selected tenant across organizations and stays idempotent on repeat runs', async () => {
    const registeredAction = upgradeActions.find(
      (candidate) => candidate.id === 'communication_channels.disable-personal-ses-channels',
    )
    expect(registeredAction).toBeDefined()
    expect(registeredAction?.version).toBe('0.12.0')
    expect(registeredAction?.scope).toBe('tenant')
    expect(registeredAction?.down).toBeUndefined()

    const selectedTenantId = randomUUID()
    const otherTenantId = randomUUID()
    const selectedOrgAId = randomUUID()
    const selectedOrgBId = randomUUID()
    const otherOrgId = randomUUID()
    const baselineUpdatedAt = new Date('2026-01-15T12:00:00.000Z')
    const seededIds: string[] = []

    const seedChannel = (
      em: EntityManager,
      overrides: {
        tenantId: string
        organizationId: string
        providerKey: string
        displayName: string
        externalIdentifier: string
        userId: string | null
        isActive: boolean
        isPrimary: boolean
        status: CommunicationChannel['status']
        deletedAt?: Date | null
      },
    ): CommunicationChannel => {
      const row = em.create(CommunicationChannel, {
        id: randomUUID(),
        providerKey: overrides.providerKey,
        channelType: 'email',
        displayName: overrides.displayName,
        externalIdentifier: overrides.externalIdentifier,
        credentialsRef: randomUUID(),
        capabilities: {},
        userId: overrides.userId,
        isActive: overrides.isActive,
        isPrimary: overrides.isPrimary,
        visibility: overrides.userId ? 'private' : 'shared',
        status: overrides.status,
        lastError: null,
        tenantId: overrides.tenantId,
        organizationId: overrides.organizationId,
        createdAt: baselineUpdatedAt,
        updatedAt: baselineUpdatedAt,
        deletedAt: overrides.deletedAt ?? null,
      })
      em.persist(row)
      seededIds.push(row.id)
      return row
    }

    try {
      const seedEm = requestEm()
      const selectedPersonalPrimary = seedChannel(seedEm, {
        tenantId: selectedTenantId,
        organizationId: selectedOrgAId,
        providerKey: 'ses',
        displayName: 'Selected Personal Primary SES',
        externalIdentifier: 'personal-primary@example.test',
        userId: randomUUID(),
        isActive: true,
        isPrimary: true,
        status: 'connected',
      })
      const selectedPersonalOtherOrg = seedChannel(seedEm, {
        tenantId: selectedTenantId,
        organizationId: selectedOrgBId,
        providerKey: 'ses',
        displayName: 'Selected Personal Other Org SES',
        externalIdentifier: 'personal-other-org@example.test',
        userId: randomUUID(),
        isActive: false,
        isPrimary: false,
        status: 'requires_reauth',
      })
      const selectedTenantWideSes = seedChannel(seedEm, {
        tenantId: selectedTenantId,
        organizationId: selectedOrgAId,
        providerKey: 'ses',
        displayName: 'Selected Tenant SES Control',
        externalIdentifier: 'tenant-ses@example.test',
        userId: null,
        isActive: true,
        isPrimary: false,
        status: 'connected',
      })
      const selectedPersonalNonSes = seedChannel(seedEm, {
        tenantId: selectedTenantId,
        organizationId: selectedOrgAId,
        providerKey: 'gmail',
        displayName: 'Selected Personal Gmail Control',
        externalIdentifier: 'personal-gmail@example.test',
        userId: randomUUID(),
        isActive: true,
        isPrimary: true,
        status: 'connected',
      })
      const selectedPersonalSoftDeleted = seedChannel(seedEm, {
        tenantId: selectedTenantId,
        organizationId: selectedOrgAId,
        providerKey: 'ses',
        displayName: 'Selected Soft Deleted SES Control',
        externalIdentifier: 'personal-deleted@example.test',
        userId: randomUUID(),
        isActive: true,
        isPrimary: false,
        status: 'connected',
        deletedAt: new Date('2026-01-10T00:00:00.000Z'),
      })
      const otherTenantPersonalSes = seedChannel(seedEm, {
        tenantId: otherTenantId,
        organizationId: otherOrgId,
        providerKey: 'ses',
        displayName: 'Other Tenant Personal SES Control',
        externalIdentifier: 'other-tenant-ses@example.test',
        userId: randomUUID(),
        isActive: true,
        isPrimary: true,
        status: 'connected',
      })
      await seedEm.flush()

      // Normalize baseline updated_at in DB so assertions distinguish mutated vs untouched rows.
      await requestEm().nativeUpdate(
        CommunicationChannel,
        { id: { $in: seededIds } },
        { updatedAt: baselineUpdatedAt },
      )

      const runRegisteredAction = async () => {
        await registeredAction!.run({
          em: requestEm(),
          tenantId: selectedTenantId,
          organizationId: selectedOrgAId,
        } as unknown as UpgradeActionContext)
      }

      const load = async (id: string) => requestEm().findOneOrFail(CommunicationChannel, { id })

      // First invocation: disables only non-deleted personal SES rows for selectedTenantId.
      await runRegisteredAction()

      const afterFirstPrimary = await load(selectedPersonalPrimary.id)
      expect(afterFirstPrimary).toMatchObject({
        isActive: false,
        isPrimary: false,
        status: 'disconnected',
        lastError: DISABLED_PERSONAL_SES_CHANNEL_ERROR,
      })
      expect(afterFirstPrimary.updatedAt.getTime()).toBeGreaterThan(baselineUpdatedAt.getTime())

      const afterFirstOtherOrg = await load(selectedPersonalOtherOrg.id)
      expect(afterFirstOtherOrg).toMatchObject({
        isActive: false,
        isPrimary: false,
        status: 'disconnected',
        lastError: DISABLED_PERSONAL_SES_CHANNEL_ERROR,
      })
      expect(afterFirstOtherOrg.updatedAt.getTime()).toBeGreaterThan(baselineUpdatedAt.getTime())

      // Controls remain completely untouched.
      const afterFirstTenantSes = await load(selectedTenantWideSes.id)
      expect(afterFirstTenantSes).toMatchObject({
        isActive: true,
        isPrimary: false,
        status: 'connected',
        lastError: null,
      })
      expect(afterFirstTenantSes.updatedAt.getTime()).toBe(baselineUpdatedAt.getTime())

      const afterFirstNonSes = await load(selectedPersonalNonSes.id)
      expect(afterFirstNonSes).toMatchObject({
        isActive: true,
        isPrimary: true,
        status: 'connected',
        lastError: null,
      })
      expect(afterFirstNonSes.updatedAt.getTime()).toBe(baselineUpdatedAt.getTime())

      const afterFirstSoftDeleted = await load(selectedPersonalSoftDeleted.id)
      expect(afterFirstSoftDeleted).toMatchObject({
        isActive: true,
        isPrimary: false,
        status: 'connected',
        lastError: null,
      })
      expect(afterFirstSoftDeleted.deletedAt).not.toBeNull()
      expect(afterFirstSoftDeleted.updatedAt.getTime()).toBe(baselineUpdatedAt.getTime())

      const afterFirstOtherTenant = await load(otherTenantPersonalSes.id)
      expect(afterFirstOtherTenant).toMatchObject({
        isActive: true,
        isPrimary: true,
        status: 'connected',
        lastError: null,
      })
      expect(afterFirstOtherTenant.updatedAt.getTime()).toBe(baselineUpdatedAt.getTime())

      // Second invocation: repeat-run stability — already-disabled rows and controls stay untouched.
      await new Promise((resolve) => setTimeout(resolve, 25))
      await runRegisteredAction()

      const afterSecondPrimary = await load(selectedPersonalPrimary.id)
      expect(afterSecondPrimary).toMatchObject({
        isActive: false,
        isPrimary: false,
        status: 'disconnected',
        lastError: DISABLED_PERSONAL_SES_CHANNEL_ERROR,
      })
      expect(afterSecondPrimary.updatedAt.getTime()).toBe(afterFirstPrimary.updatedAt.getTime())

      const afterSecondOtherOrg = await load(selectedPersonalOtherOrg.id)
      expect(afterSecondOtherOrg).toMatchObject({
        isActive: false,
        isPrimary: false,
        status: 'disconnected',
        lastError: DISABLED_PERSONAL_SES_CHANNEL_ERROR,
      })
      expect(afterSecondOtherOrg.updatedAt.getTime()).toBe(afterFirstOtherOrg.updatedAt.getTime())

      for (const controlId of [
        selectedTenantWideSes.id,
        selectedPersonalNonSes.id,
        selectedPersonalSoftDeleted.id,
        otherTenantPersonalSes.id,
      ]) {
        const controlAfterSecond = await load(controlId)
        expect(controlAfterSecond.updatedAt.getTime()).toBe(baselineUpdatedAt.getTime())
      }
    } finally {
      if (seededIds.length > 0 && orm) {
        await requestEm().nativeDelete(CommunicationChannel, { id: { $in: seededIds } })
      }
    }
  })
})
